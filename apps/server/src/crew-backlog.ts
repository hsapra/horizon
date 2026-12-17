import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CLOSED_WORK_ITEM_STATUSES,
  type EvidenceProvenance,
  type LegacyWorkItemStatus,
  type WorkCompletionPolicy,
  type WorkDeliveryReceipt,
  type WorkItem,
  type WorkItemAttempt,
  type WorkTransitionErrorCode,
  type WorkVerificationReceipt,
  normalizeWorkItemStatus,
  selectActionableWorkItems,
  validateWorkItemTransition,
} from "@horizon/core";

export interface UpsertBacklogItemInput {
  readonly id?: string;
  readonly title: string;
  readonly status: LegacyWorkItemStatus;
  readonly objective?: string;
  readonly hypothesis?: string;
  readonly observedBehavior?: string;
  readonly existingPriorArt?: string;
  readonly evidence?: readonly string[];
  readonly unresolvedQuestions?: readonly string[];
  readonly successCriteria?: readonly string[];
  readonly blocker?: string;
  readonly waitingOn?: string;
  readonly waitingDependency?: string;
  readonly wakeAtMs?: number;
  readonly missingEvidence?: readonly string[];
  readonly missingEvidenceRequestedAt?: string;
  readonly researchExhausted?: boolean;
  readonly nextAction?: string;
  readonly decision?: string;
  readonly decisionReason?: string;
  readonly reopenRequires?: string;
  readonly estimatedImpact?: string;
  readonly measuredOutcome?: string;
  readonly requiresObservation?: boolean;
  readonly currentRevisionFingerprint?: string;
  readonly prUrl?: string;
  readonly humanFeedback?: readonly string[];
  readonly entityKey?: string;
  readonly ownerRole?: string;
  readonly allowOwnerTransfer?: boolean;
  readonly expectedRevision?: number;
  readonly priority?: number;
  readonly newEvidence?: string | readonly string[];
  readonly newHypothesis?: string;
  readonly newInput?: string;
  /** Optional runtime-verified delivery receipt attached atomically during upsert. */
  readonly deliveryReceipt?: WorkDeliveryReceipt;
  /** Optional runtime-verified verification receipt attached atomically during upsert. */
  readonly verificationReceipt?: WorkVerificationReceipt;
}

export type UpsertBacklogOutcome =
  | {
      readonly ok: true;
      readonly created: boolean;
      readonly item: WorkItem;
      readonly totalItems: number;
    }
  | {
      readonly ok: false;
      readonly error: "invalid_input" | WorkTransitionErrorCode;
      readonly message: string;
      readonly existingItem?: WorkItem;
    };

export interface RecordBacklogOutcomeInput {
  readonly id: string;
  readonly status?: LegacyWorkItemStatus;
  readonly prUrl?: string;
  readonly measuredOutcome?: string;
  readonly humanFeedback?: string | readonly string[];
  readonly deliveryReceipt?: WorkDeliveryReceipt;
  readonly policy?: WorkCompletionPolicy;
}

export interface RecordWorkAttemptInput {
  readonly id: string;
  readonly summary: string;
  readonly outcome: "succeeded" | "failed" | "inconclusive";
  readonly actor?: string;
}

export interface RecordWorkVerificationInput {
  readonly id: string;
  readonly verifier: string;
  readonly verdict: "pass" | "fail";
  readonly summary: string;
  readonly provenance: EvidenceProvenance;
  readonly revisionFingerprint?: string;
  readonly verifiedScopes?: readonly string[];
  readonly verifiedCriteria?: readonly string[];
}

export interface RecordWorkDeliveryInput {
  readonly id: string;
  readonly kind: string;
  readonly target: string;
  readonly summary: string;
  readonly url?: string;
  readonly provenance: EvidenceProvenance;
  readonly confirmedBy?: string;
  readonly hostAttested?: boolean;
  readonly outboxKey?: string;
  readonly attestationDigest?: string;
  readonly subjectRevisionFingerprint?: string;
  /** When true, also attempts to advance status to `delivered` (or `measuring` when requiresObservation is true). */
  readonly markDelivered?: boolean;
  readonly policy?: WorkCompletionPolicy;
}

export type OutcomeSignalKind =
  | "inbox_approved"
  | "inbox_edited"
  | "inbox_rejected"
  | "steering_correction"
  | "pr_merged"
  | "pr_closed_unmerged"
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
  /** Crew harness version active when this real-world outcome occurred. */
  readonly harnessVersion?: string;
  /** Persistent agent ID (`fleet.json`) attributed to this outcome when known. */
  readonly agentId?: string;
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
  let candidate = `wi_${base}`;
  let idx = 2;
  while (existingIds.has(candidate)) {
    candidate = `wi_${base}_${idx}`;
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

function parseAttempts(raw: unknown): readonly WorkItemAttempt[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkItemAttempt[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const r = entry as Record<string, unknown>;
    const summary = typeof r.summary === "string" ? r.summary.trim() : "";
    const outcome =
      r.outcome === "succeeded" || r.outcome === "failed" || r.outcome === "inconclusive"
        ? r.outcome
        : "inconclusive";
    if (!summary) {
      continue;
    }
    out.push({
      summary: summary.slice(0, 400),
      outcome,
      at: typeof r.at === "string" && r.at.trim() ? r.at.trim() : new Date(0).toISOString(),
      ...(typeof r.actor === "string" && r.actor.trim() ? { actor: r.actor.trim() } : {}),
    });
  }
  return out.slice(-20);
}

function parseDeliveryReceipts(raw: unknown): readonly WorkDeliveryReceipt[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkDeliveryReceipt[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const r = entry as Record<string, unknown>;
    const kind = typeof r.kind === "string" ? r.kind.trim() : "";
    const target = typeof r.target === "string" ? r.target.trim() : "";
    const summary = typeof r.summary === "string" ? r.summary.trim() : "";
    const provenance: EvidenceProvenance = r.provenance === "replayed" ? "replayed" : "recorded";
    if (!kind || !summary) {
      continue;
    }
    out.push({
      kind: kind.slice(0, 80),
      target: target.slice(0, 200),
      summary: summary.slice(0, 400),
      ...(typeof r.url === "string" && r.url.trim() ? { url: r.url.trim().slice(0, 300) } : {}),
      provenance,
      recordedAt:
        typeof r.recordedAt === "string" && r.recordedAt.trim()
          ? r.recordedAt.trim()
          : new Date(0).toISOString(),
      ...(typeof r.confirmedBy === "string" && r.confirmedBy.trim()
        ? { confirmedBy: r.confirmedBy.trim().slice(0, 120) }
        : {}),
      ...(typeof r.hostAttested === "boolean" ? { hostAttested: r.hostAttested } : {}),
      ...(typeof r.outboxKey === "string" && r.outboxKey.trim()
        ? { outboxKey: r.outboxKey.trim().slice(0, 128) }
        : {}),
      ...(typeof r.attestationDigest === "string" && r.attestationDigest.trim()
        ? { attestationDigest: r.attestationDigest.trim().slice(0, 128) }
        : {}),
      ...(typeof r.subjectRevisionFingerprint === "string" && r.subjectRevisionFingerprint.trim()
        ? { subjectRevisionFingerprint: r.subjectRevisionFingerprint.trim().slice(0, 120) }
        : {}),
    });
  }
  return out.slice(-20);
}

function parseVerificationReceipts(raw: unknown): readonly WorkVerificationReceipt[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkVerificationReceipt[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const r = entry as Record<string, unknown>;
    const verifier = typeof r.verifier === "string" ? r.verifier.trim() : "";
    const verdict = r.verdict === "pass" || r.verdict === "fail" ? r.verdict : null;
    const summary = typeof r.summary === "string" ? r.summary.trim() : "";
    const provenance: EvidenceProvenance = r.provenance === "replayed" ? "replayed" : "recorded";
    if (!verifier || !verdict) {
      continue;
    }
    out.push({
      verifier: verifier.slice(0, 120),
      verdict,
      summary: summary.slice(0, 400),
      provenance,
      recordedAt:
        typeof r.recordedAt === "string" && r.recordedAt.trim()
          ? r.recordedAt.trim()
          : new Date(0).toISOString(),
      ...(typeof r.revisionFingerprint === "string" && r.revisionFingerprint.trim()
        ? { revisionFingerprint: r.revisionFingerprint.trim().slice(0, 120) }
        : {}),
      ...(Array.isArray(r.verifiedScopes) && r.verifiedScopes.length > 0
        ? {
            verifiedScopes: r.verifiedScopes
              .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              .map((x) => x.trim())
              .slice(0, 20),
          }
        : {}),
      ...(Array.isArray(r.verifiedCriteria) && r.verifiedCriteria.length > 0
        ? {
            verifiedCriteria: r.verifiedCriteria
              .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
              .map((x) => x.trim())
              .slice(0, 20),
          }
        : {}),
    });
  }
  return out.slice(-20);
}

function deriveVerificationStatus(
  receipts: readonly WorkVerificationReceipt[],
): "unverified" | "passed" | "failed" {
  const live = receipts.filter((r) => r.provenance === "recorded");
  const latest = live.at(-1);
  if (!latest) {
    return "unverified";
  }
  return latest.verdict === "pass" ? "passed" : "failed";
}

export function readBacklog(crewDir: string): readonly WorkItem[] {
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
    const items: WorkItem[] = [];
    for (const raw of list) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      const r = raw as Record<string, unknown>;
      const id = typeof r.id === "string" && r.id.trim() ? r.id.trim() : "";
      const title = typeof r.title === "string" && r.title.trim() ? r.title.trim() : "";
      const status = normalizeWorkItemStatus(r.status) ?? "discovered";
      if (!id || !title) {
        continue;
      }
      const verificationReceipts = parseVerificationReceipts(r.verificationReceipts);
      const deliveryReceipts = parseDeliveryReceipts(r.deliveryReceipts);
      const verificationStatus =
        r.verificationStatus === "passed" || r.verificationStatus === "failed"
          ? r.verificationStatus
          : deriveVerificationStatus(verificationReceipts);
      const priority =
        typeof r.priority === "number" && Number.isFinite(r.priority)
          ? Math.max(1, Math.min(5, Math.round(r.priority)))
          : undefined;
      items.push({
        id,
        title,
        status,
        ...(typeof r.objective === "string" && r.objective.trim()
          ? { objective: r.objective.trim() }
          : {}),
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
        triedApproaches: parseAttempts(r.triedApproaches),
        successCriteria: Array.isArray(r.successCriteria)
          ? r.successCriteria.filter(
              (x): x is string => typeof x === "string" && x.trim().length > 0,
            )
          : [],
        ...(typeof r.blocker === "string" && r.blocker.trim() ? { blocker: r.blocker.trim() } : {}),
        ...(typeof r.waitingOn === "string" && r.waitingOn.trim()
          ? { waitingOn: r.waitingOn.trim() }
          : {}),
        ...(typeof r.waitingDependency === "string" && r.waitingDependency.trim()
          ? { waitingDependency: r.waitingDependency.trim() }
          : {}),
        ...(typeof r.wakeAtMs === "number" && Number.isFinite(r.wakeAtMs) && r.wakeAtMs > 0
          ? { wakeAtMs: Math.round(r.wakeAtMs) }
          : {}),
        ...(Array.isArray(r.missingEvidence) && r.missingEvidence.length > 0
          ? {
              missingEvidence: r.missingEvidence.filter(
                (x): x is string => typeof x === "string" && x.trim().length > 0,
              ),
            }
          : {}),
        ...(typeof r.missingEvidenceRequestedAt === "string" && r.missingEvidenceRequestedAt.trim()
          ? { missingEvidenceRequestedAt: r.missingEvidenceRequestedAt.trim() }
          : {}),
        ...(typeof r.researchAttempts === "number" &&
        Number.isFinite(r.researchAttempts) &&
        r.researchAttempts >= 0
          ? { researchAttempts: Math.round(r.researchAttempts) }
          : {}),
        ...(r.researchExhausted === true ? { researchExhausted: true } : {}),
        ...(typeof r.nextAction === "string" && r.nextAction.trim()
          ? { nextAction: r.nextAction.trim() }
          : {}),
        verificationStatus,
        verificationReceipts,
        deliveryReceipts,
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
        ...(r.requiresObservation === true ? { requiresObservation: true } : {}),
        ...(typeof r.currentRevisionFingerprint === "string" && r.currentRevisionFingerprint.trim()
          ? { currentRevisionFingerprint: r.currentRevisionFingerprint.trim() }
          : {}),
        ...(typeof r.prUrl === "string" && r.prUrl.trim() ? { prUrl: r.prUrl.trim() } : {}),
        ...(Array.isArray(r.humanFeedback) && r.humanFeedback.length > 0
          ? {
              humanFeedback: r.humanFeedback.filter(
                (x): x is string => typeof x === "string" && x.trim().length > 0,
              ),
            }
          : {}),
        ...(typeof r.entityKey === "string" && r.entityKey.trim()
          ? { entityKey: r.entityKey.trim() }
          : {}),
        ...(typeof r.ownerRole === "string" && r.ownerRole.trim()
          ? { ownerRole: r.ownerRole.trim() }
          : {}),
        ...(priority !== undefined ? { priority } : {}),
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

export function renderBacklogMarkdown(items: readonly WorkItem[]): string {
  if (items.length === 0) {
    return "# Durable Work Queue\n\nNo work items recorded yet.\n";
  }
  const active = items.filter((i) => !CLOSED_WORK_ITEM_STATUSES.has(i.status));
  const closed = items.filter((i) => CLOSED_WORK_ITEM_STATUSES.has(i.status));
  const formatItem = (item: WorkItem): string => {
    const lines = [
      `### [${item.status}] ${item.title} (\`${item.id}\`, rev ${item.revision}, verify=${item.verificationStatus})`,
    ];
    if (item.objective) {
      lines.push(`- **Objective:** ${item.objective}`);
    }
    if (item.hypothesis) {
      lines.push(`- **Why / Hypothesis:** ${item.hypothesis}`);
    }
    if (item.observedBehavior) {
      lines.push(`- **Observed:** ${item.observedBehavior}`);
    }
    if (item.existingPriorArt) {
      lines.push(`- **Existing prior art:** ${item.existingPriorArt}`);
    }
    if (item.successCriteria.length > 0) {
      lines.push(`- **Success criteria:** ${item.successCriteria.join(" | ")}`);
    }
    if (item.ownerRole) {
      lines.push(`- **Owner:** ${item.ownerRole}`);
    }
    if (item.blocker) {
      lines.push(`- **Blocker:** ${item.blocker}`);
    }
    if (item.waitingOn) {
      lines.push(`- **Waiting on:** ${item.waitingOn}`);
    }
    if (item.waitingDependency) {
      lines.push(`- **Waiting dependency:** ${item.waitingDependency}`);
    }
    if (item.wakeAtMs !== undefined) {
      lines.push(`- **Due retry:** ${new Date(item.wakeAtMs).toISOString()}`);
    }
    if (item.missingEvidence && item.missingEvidence.length > 0) {
      lines.push(`- **Missing evidence:** ${item.missingEvidence.join(" | ")}`);
    }
    if (item.researchExhausted) {
      lines.push(
        "- **Research status:** Exhausted (requires changed hypothesis, input, or new evidence)",
      );
    }
    if (item.nextAction) {
      lines.push(`- **Next action:** ${item.nextAction}`);
    }
    if (item.estimatedImpact) {
      lines.push(`- **Estimated impact:** ${item.estimatedImpact}`);
    }
    if (item.triedApproaches.length > 0) {
      lines.push(
        `- **Tried:** ${item.triedApproaches.map((a) => `[${a.outcome}] ${a.summary}`).join(" | ")}`,
      );
    }
    if (item.deliveryReceipts.length > 0) {
      lines.push(
        `- **Deliveries:** ${item.deliveryReceipts.map((d) => `[${d.provenance}] ${d.kind} -> ${d.target}${d.url ? ` (${d.url})` : ""}: ${d.summary}`).join(" | ")}`,
      );
    } else if (item.prUrl) {
      lines.push(`- **Deliverable:** ${item.prUrl}`);
    }
    if (item.decision || item.decisionReason) {
      lines.push(
        `- **Decision:** ${[item.decision, item.decisionReason].filter(Boolean).join(" — ")}`,
      );
    }
    if (item.reopenRequires) {
      lines.push(`- **Reopen requires:** ${item.reopenRequires}`);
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
    "# Durable Work Queue",
    "",
    `Total items: ${items.length} (${active.length} active, ${closed.length} delivered/settled)`,
    "",
    ...(active.length > 0 ? ["## Active Work Items", "", ...active.map(formatItem), ""] : []),
    ...(closed.length > 0
      ? [
          "## Delivered / Settled (Anti-reopen gate enforced on rejected & already_covered)",
          "",
          ...closed.map(formatItem),
          "",
        ]
      : []),
  ].join("\n");
}

export function writeBacklog(crewDir: string, items: readonly WorkItem[]): void {
  mkdirSync(crewDir, { recursive: true });
  writeFileSync(join(crewDir, "BACKLOG.json"), JSON.stringify({ items }, null, 2), "utf8");
  writeFileSync(join(crewDir, "BACKLOG.md"), renderBacklogMarkdown(items), "utf8");
}

export function upsertBacklogItem(
  crewDir: string,
  input: UpsertBacklogItemInput,
  nowMs = Date.now(),
  policy?: WorkCompletionPolicy,
): UpsertBacklogOutcome {
  const title = input.title.trim();
  if (!title) {
    return {
      ok: false,
      error: "invalid_input",
      message: "work.upsert requires a non-empty title",
    };
  }
  const normalizedStatus = normalizeWorkItemStatus(input.status);
  if (!normalizedStatus) {
    return {
      ok: false,
      error: "invalid_input",
      message: `Invalid work item status "${String(input.status)}"`,
    };
  }

  const existingItems = [...readBacklog(crewDir)];
  const existingIds = new Set(existingItems.map((i) => i.id));
  const targetNormTitle = normalizeKey(title);
  const targetNormHyp = input.hypothesis?.trim() ? normalizeKey(input.hypothesis) : "";
  let matchIdx = existingItems.findIndex(
    (item) =>
      (input.id && item.id === input.id.trim()) || normalizeKey(item.title) === targetNormTitle,
  );
  // Prevent creating a duplicate study for the exact same exhausted hypothesis under a new title.
  if (
    matchIdx < 0 &&
    targetNormHyp &&
    (normalizedStatus === "investigating" || normalizedStatus === "discovered")
  ) {
    const exhaustedHypIdx = existingItems.findIndex(
      (item) =>
        item.researchExhausted &&
        item.hypothesis &&
        normalizeKey(item.hypothesis) === targetNormHyp,
    );
    if (exhaustedHypIdx >= 0) {
      matchIdx = exhaustedHypIdx;
    }
  }
  const existing = matchIdx >= 0 ? existingItems[matchIdx] : undefined;

  const newEvList = toStringList(input.newEvidence);
  const nextSuccessCriteria =
    input.successCriteria !== undefined
      ? mergeStringList([], input.successCriteria)
      : (existing?.successCriteria ?? []);
  const nextPrUrl = input.prUrl?.trim() || input.deliveryReceipt?.url?.trim() || existing?.prUrl;
  const nextMeasured = input.measuredOutcome?.trim() || existing?.measuredOutcome;
  const nextRequiresObservation =
    input.requiresObservation !== undefined
      ? input.requiresObservation
      : existing?.requiresObservation;
  const nextCurrentRevisionFingerprint =
    input.currentRevisionFingerprint?.trim() || existing?.currentRevisionFingerprint;

  // Enforce runtime transition rules (optimistic revision, anti-reopen, exhausted study, live-only delivery receipt, verification gate).
  const check = validateWorkItemTransition({
    ...(existing ? { existing } : {}),
    nextStatus: normalizedStatus,
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    newEvidence: newEvList,
    ...(input.newHypothesis ? { newHypothesis: input.newHypothesis } : {}),
    ...(input.newInput ? { newInput: input.newInput } : {}),
    ...(input.deliveryReceipt ? { incomingDeliveries: [input.deliveryReceipt] } : {}),
    ...(input.verificationReceipt ? { incomingVerifications: [input.verificationReceipt] } : {}),
    nextSuccessCriteria,
    ...(nextCurrentRevisionFingerprint
      ? { currentRevisionFingerprint: nextCurrentRevisionFingerprint }
      : {}),
    ...(nextMeasured ? { nextMeasuredOutcome: nextMeasured } : {}),
    ...(nextPrUrl ? { nextPrUrl } : {}),
    ...(policy ? { policy } : {}),
  });
  if (!check.ok) {
    return {
      ok: false,
      error: check.error,
      message: check.message,
      ...(existing ? { existingItem: existing } : {}),
    };
  }

  const stamp = new Date(nowMs).toISOString();
  const mergedEvidence = mergeStringList(existing?.evidence, [
    ...(input.evidence ?? []),
    ...newEvList,
  ]);
  const mergedQuestions =
    input.unresolvedQuestions !== undefined
      ? mergeStringList([], input.unresolvedQuestions)
      : (existing?.unresolvedQuestions ?? []);
  const mergedFeedback = mergeStringList(existing?.humanFeedback, input.humanFeedback);
  const mergedDeliveries: readonly WorkDeliveryReceipt[] = input.deliveryReceipt
    ? [...(existing?.deliveryReceipts ?? []), input.deliveryReceipt].slice(-20)
    : (existing?.deliveryReceipts ?? []);
  const mergedVerifications: readonly WorkVerificationReceipt[] = input.verificationReceipt
    ? [...(existing?.verificationReceipts ?? []), input.verificationReceipt].slice(-20)
    : (existing?.verificationReceipts ?? []);

  const nextObjective = input.objective?.trim() || existing?.objective;
  const nextHypothesis =
    input.newHypothesis?.trim() || input.hypothesis?.trim() || existing?.hypothesis;
  const nextObserved = input.observedBehavior?.trim() || existing?.observedBehavior;
  const nextPriorArt = input.existingPriorArt?.trim() || existing?.existingPriorArt;
  const nextBlocker =
    input.blocker !== undefined ? input.blocker.trim() || undefined : existing?.blocker;
  const nextWaitingOn =
    input.waitingOn !== undefined ? input.waitingOn.trim() || undefined : existing?.waitingOn;
  const nextWaitingDependency =
    input.waitingDependency !== undefined
      ? input.waitingDependency.trim() || undefined
      : existing?.waitingDependency;
  const nextWakeAtMs =
    input.wakeAtMs !== undefined
      ? Number.isFinite(input.wakeAtMs) && input.wakeAtMs > 0
        ? Math.round(input.wakeAtMs)
        : undefined
      : normalizedStatus === "waiting" || normalizedStatus === "blocked"
        ? existing?.wakeAtMs
        : undefined;
  const mergedMissingEvidence =
    input.missingEvidence !== undefined
      ? mergeStringList(existing?.missingEvidence, input.missingEvidence)
      : (existing?.missingEvidence ?? []);
  const nextMissingEvidenceRequestedAt =
    input.missingEvidenceRequestedAt?.trim() || existing?.missingEvidenceRequestedAt;
  // Clear researchExhausted when a genuinely new hypothesis/evidence/input passes validation into investigating.
  const reopenedStudy =
    Boolean(existing?.researchExhausted) &&
    (normalizedStatus === "investigating" || normalizedStatus === "discovered");
  const nextResearchExhausted =
    input.researchExhausted !== undefined
      ? input.researchExhausted
      : reopenedStudy
        ? false
        : existing?.researchExhausted;
  const nextResearchAttempts = reopenedStudy ? 0 : existing?.researchAttempts;
  const nextAction =
    input.nextAction !== undefined ? input.nextAction.trim() || undefined : existing?.nextAction;
  const nextDecision = input.decision?.trim() || existing?.decision;
  const nextDecisionReason = input.decisionReason?.trim() || existing?.decisionReason;
  const nextReopenRequires = input.reopenRequires?.trim() || existing?.reopenRequires;
  const nextImpact = input.estimatedImpact?.trim() || existing?.estimatedImpact;
  const nextEntityKey = input.entityKey?.trim() || existing?.entityKey;
  // Preserve existing owner unless explicitly transferring ownership.
  const nextOwnerRole = existing?.ownerRole
    ? input.allowOwnerTransfer && input.ownerRole?.trim()
      ? input.ownerRole.trim()
      : existing.ownerRole
    : input.ownerRole?.trim() || undefined;
  const nextPriority =
    typeof input.priority === "number" && Number.isFinite(input.priority)
      ? Math.max(1, Math.min(5, Math.round(input.priority)))
      : existing?.priority;

  const nextItem: WorkItem = {
    id: existing?.id ?? (input.id?.trim() || makeItemId(title, existingIds)),
    title: existing ? title || existing.title : title,
    status: normalizedStatus,
    ...(nextObjective ? { objective: nextObjective.slice(0, 600) } : {}),
    ...(nextHypothesis ? { hypothesis: nextHypothesis.slice(0, 600) } : {}),
    ...(nextObserved ? { observedBehavior: nextObserved.slice(0, 600) } : {}),
    ...(nextPriorArt ? { existingPriorArt: nextPriorArt.slice(0, 800) } : {}),
    evidence: mergedEvidence,
    unresolvedQuestions: mergedQuestions,
    triedApproaches: existing?.triedApproaches ?? [],
    successCriteria: nextSuccessCriteria,
    ...(nextBlocker ? { blocker: nextBlocker.slice(0, 400) } : {}),
    ...(nextWaitingOn ? { waitingOn: nextWaitingOn.slice(0, 300) } : {}),
    ...(nextWaitingDependency ? { waitingDependency: nextWaitingDependency.slice(0, 300) } : {}),
    ...(nextWakeAtMs !== undefined ? { wakeAtMs: nextWakeAtMs } : {}),
    ...(mergedMissingEvidence.length > 0 ? { missingEvidence: mergedMissingEvidence } : {}),
    ...(nextMissingEvidenceRequestedAt
      ? { missingEvidenceRequestedAt: nextMissingEvidenceRequestedAt }
      : {}),
    ...(nextResearchAttempts !== undefined ? { researchAttempts: nextResearchAttempts } : {}),
    ...(nextResearchExhausted ? { researchExhausted: true } : {}),
    ...(nextAction ? { nextAction: nextAction.slice(0, 400) } : {}),
    verificationStatus: deriveVerificationStatus(mergedVerifications),
    verificationReceipts: mergedVerifications,
    deliveryReceipts: mergedDeliveries,
    ...(nextDecision ? { decision: nextDecision.slice(0, 300) } : {}),
    ...(nextDecisionReason ? { decisionReason: nextDecisionReason.slice(0, 600) } : {}),
    ...(nextReopenRequires ? { reopenRequires: nextReopenRequires.slice(0, 400) } : {}),
    ...(nextImpact ? { estimatedImpact: nextImpact.slice(0, 300) } : {}),
    ...(nextMeasured ? { measuredOutcome: nextMeasured.slice(0, 500) } : {}),
    ...(nextRequiresObservation ? { requiresObservation: true } : {}),
    ...(nextCurrentRevisionFingerprint
      ? { currentRevisionFingerprint: nextCurrentRevisionFingerprint.slice(0, 120) }
      : {}),
    ...(nextPrUrl ? { prUrl: nextPrUrl.slice(0, 300) } : {}),
    ...(mergedFeedback.length > 0 ? { humanFeedback: mergedFeedback } : {}),
    ...(nextEntityKey ? { entityKey: nextEntityKey.slice(0, 140) } : {}),
    ...(nextOwnerRole ? { ownerRole: nextOwnerRole.slice(0, 80) } : {}),
    ...(nextPriority !== undefined ? { priority: nextPriority } : {}),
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

export function recordWorkAttempt(
  crewDir: string,
  input: RecordWorkAttemptInput,
  nowMs = Date.now(),
): { readonly ok: true; readonly item: WorkItem } | { readonly ok: false; readonly error: string } {
  const key = input.id.trim();
  const summary = input.summary.trim();
  if (!key || !summary) {
    return { ok: false, error: "work.recordAttempt requires non-empty id and summary" };
  }
  const items = [...readBacklog(crewDir)];
  const normKey = normalizeKey(key);
  const idx = items.findIndex((i) => i.id === key || normalizeKey(i.title) === normKey);
  const existing = idx >= 0 ? items[idx] : undefined;
  if (!existing) {
    return { ok: false, error: `Work item not found: ${key}` };
  }
  if (existing.researchExhausted && input.outcome === "inconclusive") {
    return {
      ok: false,
      error: `research_exhausted_requires_new_evidence: "${existing.title}" (${existing.id}) already exhausted research; provide new evidence, input, or a changed hypothesis via work.upsert before repeating.`,
    };
  }
  const attempt: WorkItemAttempt = {
    summary: summary.slice(0, 400),
    outcome: input.outcome,
    at: new Date(nowMs).toISOString(),
    ...(input.actor?.trim() ? { actor: input.actor.trim().slice(0, 120) } : {}),
  };
  const nextResearchAttempts =
    input.outcome === "inconclusive" && existing.status === "investigating"
      ? (existing.researchAttempts ?? 0) + 1
      : existing.researchAttempts;
  const becameExhausted =
    existing.researchExhausted ||
    (input.outcome === "inconclusive" &&
      existing.status === "investigating" &&
      (nextResearchAttempts ?? 0) >= 2);
  const updated: WorkItem = {
    ...existing,
    triedApproaches: [...existing.triedApproaches, attempt].slice(-20),
    ...(nextResearchAttempts !== undefined ? { researchAttempts: nextResearchAttempts } : {}),
    ...(becameExhausted ? { researchExhausted: true } : {}),
    updatedAt: attempt.at,
    revision: existing.revision + 1,
  };
  items[idx] = updated;
  writeBacklog(crewDir, items);
  return { ok: true, item: updated };
}

export function recordWorkVerification(
  crewDir: string,
  input: RecordWorkVerificationInput,
  nowMs = Date.now(),
): { readonly ok: true; readonly item: WorkItem } | { readonly ok: false; readonly error: string } {
  const key = input.id.trim();
  if (!key || !input.verifier.trim()) {
    return { ok: false, error: "work.recordVerification requires id and verifier" };
  }
  const items = [...readBacklog(crewDir)];
  const normKey = normalizeKey(key);
  const idx = items.findIndex(
    (i) => i.id === key || i.entityKey === key || normalizeKey(i.title) === normKey,
  );
  const existing = idx >= 0 ? items[idx] : undefined;
  if (!existing) {
    return { ok: false, error: `Work item not found: ${key}` };
  }
  const receipt: WorkVerificationReceipt = {
    verifier: input.verifier.trim().slice(0, 120),
    verdict: input.verdict,
    summary: input.summary.trim().slice(0, 400),
    provenance: input.provenance,
    recordedAt: new Date(nowMs).toISOString(),
    ...(input.revisionFingerprint?.trim()
      ? { revisionFingerprint: input.revisionFingerprint.trim().slice(0, 120) }
      : {}),
    ...(input.verifiedScopes && input.verifiedScopes.length > 0
      ? {
          verifiedScopes: input.verifiedScopes
            .map((s) => s.trim())
            .filter(Boolean)
            .slice(0, 20),
        }
      : {}),
    ...(input.verifiedCriteria && input.verifiedCriteria.length > 0
      ? {
          verifiedCriteria: input.verifiedCriteria
            .map((c) => c.trim())
            .filter(Boolean)
            .slice(0, 20),
        }
      : {}),
  };
  const nextReceipts = [...existing.verificationReceipts, receipt].slice(-20);
  const updated: WorkItem = {
    ...existing,
    verificationReceipts: nextReceipts,
    verificationStatus: deriveVerificationStatus(nextReceipts),
    updatedAt: receipt.recordedAt,
    revision: existing.revision + 1,
  };
  items[idx] = updated;
  writeBacklog(crewDir, items);
  return { ok: true, item: updated };
}

export function recordWorkDelivery(
  crewDir: string,
  input: RecordWorkDeliveryInput,
  nowMs = Date.now(),
): { readonly ok: true; readonly item: WorkItem } | { readonly ok: false; readonly error: string } {
  const key = input.id.trim();
  if (!key || !input.kind.trim() || !input.summary.trim()) {
    return { ok: false, error: "work.recordDelivery requires id, kind, and summary" };
  }
  const items = [...readBacklog(crewDir)];
  const normKey = normalizeKey(key);
  const idx = items.findIndex(
    (i) => i.id === key || i.entityKey === key || normalizeKey(i.title) === normKey,
  );
  const existing = idx >= 0 ? items[idx] : undefined;
  if (!existing) {
    return { ok: false, error: `Work item not found: ${key}` };
  }
  const receipt: WorkDeliveryReceipt = {
    kind: input.kind.trim().slice(0, 80),
    target: input.target.trim().slice(0, 200),
    summary: input.summary.trim().slice(0, 400),
    ...(input.url?.trim() ? { url: input.url.trim().slice(0, 300) } : {}),
    provenance: input.provenance,
    recordedAt: new Date(nowMs).toISOString(),
    ...(input.confirmedBy?.trim() ? { confirmedBy: input.confirmedBy.trim().slice(0, 120) } : {}),
    ...(typeof input.hostAttested === "boolean" ? { hostAttested: input.hostAttested } : {}),
    ...(input.outboxKey?.trim() ? { outboxKey: input.outboxKey.trim().slice(0, 128) } : {}),
    ...(input.attestationDigest?.trim()
      ? { attestationDigest: input.attestationDigest.trim().slice(0, 128) }
      : {}),
    ...(input.subjectRevisionFingerprint?.trim()
      ? { subjectRevisionFingerprint: input.subjectRevisionFingerprint.trim().slice(0, 120) }
      : {}),
  };

  let nextStatus = existing.status;
  if (input.markDelivered) {
    const check = validateWorkItemTransition({
      existing,
      nextStatus: "delivered",
      incomingDeliveries: [receipt],
      ...(existing.currentRevisionFingerprint
        ? { currentRevisionFingerprint: existing.currentRevisionFingerprint }
        : {}),
      ...(receipt.url ? { nextPrUrl: receipt.url } : {}),
      ...(input.policy ? { policy: input.policy } : {}),
    });
    if (!check.ok) {
      return { ok: false, error: check.message };
    }
    // Delivered items requiring downstream observation stay visibly measurable in `measuring`.
    nextStatus = existing.requiresObservation ? "measuring" : "delivered";
  }

  const updated: WorkItem = {
    ...existing,
    status: nextStatus,
    deliveryReceipts: [...existing.deliveryReceipts, receipt].slice(-20),
    ...(receipt.url && !existing.prUrl ? { prUrl: receipt.url } : {}),
    updatedAt: receipt.recordedAt,
    revision: existing.revision + 1,
  };
  items[idx] = updated;
  writeBacklog(crewDir, items);
  return { ok: true, item: updated };
}

export function recordBacklogOutcome(
  crewDir: string,
  input: RecordBacklogOutcomeInput,
  nowMs = Date.now(),
): { readonly ok: true; readonly item: WorkItem } | { readonly ok: false; readonly error: string } {
  const key = input.id.trim();
  if (!key) {
    return { ok: false, error: "work.recordOutcome requires an id" };
  }
  const items = [...readBacklog(crewDir)];
  const normKey = normalizeKey(key);
  const idx = items.findIndex((i) => i.id === key || normalizeKey(i.title) === normKey);
  const existing = idx >= 0 ? items[idx] : undefined;
  if (!existing) {
    return { ok: false, error: `Work item not found: ${key}` };
  }
  const nextStatus =
    (input.status ? normalizeWorkItemStatus(input.status) : null) ?? existing.status;
  const feedbackIncoming = toStringList(input.humanFeedback);
  const mergedFeedback = mergeStringList(existing.humanFeedback, feedbackIncoming);
  const nextPrUrl = input.prUrl?.trim() || input.deliveryReceipt?.url?.trim() || existing.prUrl;
  const nextMeasured = input.measuredOutcome?.trim() || existing.measuredOutcome;
  const nextDeliveries = input.deliveryReceipt
    ? [...existing.deliveryReceipts, input.deliveryReceipt].slice(-20)
    : existing.deliveryReceipts;

  if (nextStatus !== existing.status) {
    const check = validateWorkItemTransition({
      existing,
      nextStatus,
      ...(input.deliveryReceipt ? { incomingDeliveries: [input.deliveryReceipt] } : {}),
      ...(nextMeasured ? { nextMeasuredOutcome: nextMeasured } : {}),
      ...(nextPrUrl ? { nextPrUrl } : {}),
      ...(input.policy ? { policy: input.policy } : {}),
    });
    if (!check.ok) {
      return { ok: false, error: check.message };
    }
  }

  const updated: WorkItem = {
    ...existing,
    status: nextStatus,
    deliveryReceipts: nextDeliveries,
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
 * work item strictly by deterministic identifier (exact item ID or PR/deliverable URL).
 * Unmatched feedback is still recorded in OUTCOMES.jsonl for semantic review.
 */
export function attachFeedbackToMatchingBacklogItem(
  crewDir: string,
  matchHint: string,
  feedback: string,
  nowMs = Date.now(),
  extra?: { readonly status?: LegacyWorkItemStatus; readonly prUrl?: string },
): boolean {
  const items = [...readBacklog(crewDir)];
  if (items.length === 0) {
    return false;
  }
  const hintLower = matchHint.toLowerCase();
  const normalizedPrHint = extra?.prUrl?.trim().replace(/\/+$/, "").toLowerCase();

  let target: WorkItem | undefined;
  for (const item of items) {
    if (hintLower.includes(item.id.toLowerCase())) {
      target = item;
      break;
    }
    const itemPr = item.prUrl?.trim().replace(/\/+$/, "").toLowerCase();
    if (itemPr && (normalizedPrHint === itemPr || hintLower.includes(itemPr))) {
      target = item;
      break;
    }
    if (
      item.deliveryReceipts.some((r) => {
        const u = r.url?.trim().replace(/\/+$/, "").toLowerCase();
        return Boolean(u && (normalizedPrHint === u || hintLower.includes(u)));
      })
    ) {
      target = item;
      break;
    }
  }
  if (!target) {
    return false;
  }
  const stamp = new Date(nowMs).toISOString();
  const res = recordBacklogOutcome(
    crewDir,
    {
      id: target.id,
      ...(extra?.status ? { status: extra.status } : {}),
      ...(extra?.prUrl
        ? {
            prUrl: extra.prUrl,
            deliveryReceipt: {
              kind: "external_event",
              target: extra.prUrl,
              summary: feedback,
              url: extra.prUrl,
              provenance: "recorded",
              recordedAt: stamp,
            },
          }
        : {}),
      humanFeedback: feedback,
      // External confirmation (e.g. PR merged webhook / human approval) satisfies delivery without local re-verify.
      policy: { requireIndependentVerification: false },
    },
    nowMs,
  );
  return res.ok;
}

export function formatBacklogDigest(items: readonly WorkItem[], maxChars = 4_000): string {
  if (items.length === 0) {
    return "No durable work items yet (record discoveries, hypotheses, success criteria, and decisions via work.upsert).";
  }
  const actionable = selectActionableWorkItems(items, 10);
  const blockedOrWaiting = items.filter((i) => i.status === "blocked" || i.status === "waiting");
  const closed = items.filter((i) => CLOSED_WORK_ITEM_STATUSES.has(i.status));
  const lines: string[] = [];

  if (actionable.length > 0) {
    lines.push(
      "Priority actionable work items (advance in-flight items before starting fresh discovery):",
    );
    for (const item of actionable) {
      const next = item.nextAction ? ` | next: ${item.nextAction.slice(0, 100)}` : "";
      const tried =
        item.triedApproaches.length > 0 ? ` | tried=${item.triedApproaches.length}` : "";
      const verify =
        item.verificationStatus !== "unverified" ? ` | verify=${item.verificationStatus}` : "";
      const priorArt = item.existingPriorArt
        ? ` | priorArt: ${item.existingPriorArt.slice(0, 90)}`
        : "";
      lines.push(`- [${item.status}] ${item.id}: ${item.title}${next}${tried}${verify}${priorArt}`);
    }
  }
  if (blockedOrWaiting.length > 0) {
    lines.push("Blocked / Waiting items:");
    for (const item of blockedOrWaiting.slice(0, 8)) {
      const why = item.blocker ?? item.waitingOn ?? "waiting";
      lines.push(`- [${item.status}] ${item.id}: ${item.title} — ${why.slice(0, 120)}`);
    }
  }
  if (closed.length > 0) {
    lines.push(
      "Delivered / settled items (anti-reopen gate enforced on rejected & already_covered):",
    );
    for (const item of closed.slice(0, 12)) {
      const why = item.measuredOutcome ?? item.decisionReason ?? item.existingPriorArt ?? "";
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
    : `${joined.slice(0, maxChars - 24)}\n... (use work.list)`;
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
    ...(entry.harnessVersion ? { harnessVersion: entry.harnessVersion.trim().slice(0, 60) } : {}),
    ...(entry.agentId ? { agentId: entry.agentId.trim().slice(0, 80) } : {}),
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
