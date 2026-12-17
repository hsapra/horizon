export type WorkItemStatus =
  | "discovered"
  | "investigating"
  | "ready"
  | "executing"
  | "verifying"
  | "delivered"
  | "measuring"
  | "completed"
  | "blocked"
  | "waiting"
  | "rejected"
  | "already_covered";

/** Legacy statuses accepted on read/input and mapped cleanly to canonical WorkItemStatus values. */
export type LegacyWorkItemStatus = WorkItemStatus | "implementing" | "shipped";

export const VALID_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>([
  "discovered",
  "investigating",
  "ready",
  "executing",
  "verifying",
  "delivered",
  "measuring",
  "completed",
  "blocked",
  "waiting",
  "rejected",
  "already_covered",
]);

export const CLOSED_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>([
  "already_covered",
  "rejected",
  "completed",
  "delivered",
]);

const REOPEN_GATED_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>([
  "already_covered",
  "rejected",
]);

const ACTIVE_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>([
  "discovered",
  "investigating",
  "ready",
  "executing",
  "verifying",
  "measuring",
]);

const NON_ACTIONABLE_WORK_ITEM_STATUSES: ReadonlySet<WorkItemStatus> = new Set<WorkItemStatus>([
  "completed",
  "rejected",
  "already_covered",
  "blocked",
  "waiting",
]);

export type EvidenceProvenance = "recorded" | "replayed";

export interface WorkItemAttempt {
  readonly summary: string;
  readonly outcome: "succeeded" | "failed" | "inconclusive";
  readonly at: string;
  readonly actor?: string;
}

export interface WorkDeliveryReceipt {
  readonly kind: string;
  readonly target: string;
  readonly summary: string;
  readonly url?: string;
  readonly provenance: EvidenceProvenance;
  readonly recordedAt: string;
  readonly confirmedBy?: string;
  /** True only when attested by host execution (outbox/connector receipt), never raw model claims. */
  readonly hostAttested?: boolean;
  /** Authoritative RuntimeStore outbox idempotency key that backed this live delivery. */
  readonly outboxKey?: string;
  /** Digest binding the delivery receipt to the approved/executed payload. */
  readonly attestationDigest?: string;
  /** Subject revision fingerprint at the time of delivery. */
  readonly subjectRevisionFingerprint?: string;
}

export interface WorkVerificationReceipt {
  readonly verifier: string;
  readonly verdict: "pass" | "fail";
  readonly summary: string;
  readonly provenance: EvidenceProvenance;
  readonly recordedAt: string;
  /** Deterministic revision/content fingerprint at the time verification ran (enables incremental re-verification). */
  readonly revisionFingerprint?: string;
  /** Specific scopes/components verified (e.g. paths, check names, brief sections). */
  readonly verifiedScopes?: readonly string[];
  /** Specific acceptance criteria verified by this receipt. */
  readonly verifiedCriteria?: readonly string[];
}

export interface WorkItem {
  readonly id: string;
  readonly title: string;
  readonly status: WorkItemStatus;
  /** What are we trying to accomplish? */
  readonly objective?: string;
  /** Why do we believe it's worth doing? */
  readonly hypothesis?: string;
  readonly observedBehavior?: string;
  readonly existingPriorArt?: string;
  /** What evidence do we have? */
  readonly evidence: readonly string[];
  /** What remains unknown? */
  readonly unresolvedQuestions: readonly string[];
  /** What have we already tried? */
  readonly triedApproaches: readonly WorkItemAttempt[];
  /** What would prove success? */
  readonly successCriteria: readonly string[];
  /** What is preventing progress? */
  readonly blocker?: string;
  readonly waitingOn?: string;
  /** Structured dependency (topic, entity, upstream job, or approval ID) awaited while waiting/blocked. */
  readonly waitingDependency?: string;
  /** Epoch ms when a waiting/blocked item is due for retry. */
  readonly wakeAtMs?: number;
  /** Persisted missing evidence items requested from a human or external source. */
  readonly missingEvidence?: readonly string[];
  /** ISO timestamp when the current missingEvidence set was requested (prevents duplicate asks). */
  readonly missingEvidenceRequestedAt?: string;
  /** Consecutive inconclusive research attempts under the current hypothesis/input. */
  readonly researchAttempts?: number;
  /** True once research is exhausted; requires changed hypothesis, input, or new evidence to repeat. */
  readonly researchExhausted?: boolean;
  /** What should happen next? */
  readonly nextAction?: string;
  /** Independent verification state (runtime-enforced, live receipts only). */
  readonly verificationStatus: "unverified" | "passed" | "failed";
  readonly verificationReceipts: readonly WorkVerificationReceipt[];
  /** Live delivery receipts (simulated/replayed receipts never establish live delivery). */
  readonly deliveryReceipts: readonly WorkDeliveryReceipt[];
  readonly decision?: string;
  readonly decisionReason?: string;
  readonly reopenRequires?: string;
  readonly estimatedImpact?: string;
  /** What actually happened after delivery? */
  readonly measuredOutcome?: string;
  /** When true, delivered work remains in `measuring` until real-world outcome is recorded. */
  readonly requiresObservation?: boolean;
  /** Latest subject revision fingerprint (git SHA/tree hash or workspace content digest). */
  readonly currentRevisionFingerprint?: string;
  /** Optional deliverable URL (e.g. PR, report link, ticket URL). */
  readonly prUrl?: string;
  readonly humanFeedback?: readonly string[];
  readonly entityKey?: string;
  /** Single persistent owner role assigned end-to-end to this deliverable. */
  readonly ownerRole?: string;
  /** Priority 1 (low) to 5 (critical); default 3. */
  readonly priority?: number;
  readonly updatedAt: string;
  readonly revision: number;
}

export interface WorkCompletionPolicy {
  /** Require a live (`provenance: "recorded"`) delivery receipt before marking `delivered`/`completed`. */
  readonly requireLiveDeliveryReceipt?: boolean;
  /** Require `hostAttested: true` on the live delivery receipt (never trusting model claims alone). */
  readonly requireHostAttestation?: boolean;
  /** Require an independent live (`provenance: "recorded"`) verification pass before `delivered`/`completed`. */
  readonly requireIndependentVerification?: boolean;
  /** Require a recorded `measuredOutcome` before marking `completed`. */
  readonly requireOutcomeForCompletion?: boolean;
}

export interface WorkTransitionValidationInput {
  readonly existing?: WorkItem;
  readonly nextStatus: WorkItemStatus;
  readonly expectedRevision?: number;
  readonly newEvidence?: readonly string[];
  readonly newHypothesis?: string;
  readonly newInput?: string;
  readonly incomingDeliveries?: readonly WorkDeliveryReceipt[];
  readonly incomingVerifications?: readonly WorkVerificationReceipt[];
  readonly nextSuccessCriteria?: readonly string[];
  readonly currentRevisionFingerprint?: string;
  readonly requiredCriteria?: readonly string[];
  readonly nextMeasuredOutcome?: string;
  readonly nextPrUrl?: string;
  readonly policy?: WorkCompletionPolicy;
}

export type WorkTransitionErrorCode =
  | "revision_conflict"
  | "reopen_requires_new_evidence"
  | "research_exhausted_requires_new_evidence"
  | "simulated_delivery_rejected"
  | "delivery_receipt_required"
  | "verification_required"
  | "stale_verification_evidence"
  | "outcome_required_for_completion";

export type WorkTransitionResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly error: WorkTransitionErrorCode;
      readonly message: string;
    };

export function normalizeWorkItemStatus(raw: unknown): WorkItemStatus | null {
  if (typeof raw !== "string") {
    return null;
  }
  const clean = raw.trim().toLowerCase();
  if (clean === "implementing") {
    return "executing";
  }
  if (clean === "shipped") {
    return "delivered";
  }
  return VALID_WORK_ITEM_STATUSES.has(clean as WorkItemStatus) ? (clean as WorkItemStatus) : null;
}

export function isValidWorkItemStatus(raw: unknown): raw is LegacyWorkItemStatus {
  return normalizeWorkItemStatus(raw) !== null;
}

function normalizeForCompare(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

export function hasLiveDeliveryReceipt(
  item: Pick<WorkItem, "deliveryReceipts" | "prUrl">,
  incoming?: readonly WorkDeliveryReceipt[],
  _incomingPrUrl?: string,
  options?: { readonly requireHostAttestation?: boolean },
): { readonly hasLive: boolean; readonly hasOnlySimulated: boolean } {
  // Bare URLs (prUrl) NEVER establish live delivery — a recorded WorkDeliveryReceipt is required.
  const all = [...item.deliveryReceipts, ...(incoming ?? [])];
  const liveCount = all.filter(
    (r) =>
      r.provenance === "recorded" &&
      (options?.requireHostAttestation ? r.hostAttested === true : r.hostAttested !== false),
  ).length;
  const simulatedCount = all.filter(
    (r) => r.provenance === "replayed" || r.hostAttested === false,
  ).length;
  if (liveCount > 0) {
    return { hasLive: true, hasOnlySimulated: false };
  }
  return { hasLive: false, hasOnlySimulated: simulatedCount > 0 };
}

export function hasLiveVerificationPass(
  receipts: readonly WorkVerificationReceipt[],
  incoming?: readonly WorkVerificationReceipt[],
  options?: {
    readonly currentRevisionFingerprint?: string;
    readonly requiredCriteria?: readonly string[];
  },
): boolean {
  const all = [...receipts, ...(incoming ?? [])];
  const liveReceipts = all.filter((r) => r.provenance === "recorded");
  const latest = liveReceipts.at(-1);
  if (latest?.verdict !== "pass") {
    return false;
  }
  if (options?.currentRevisionFingerprint) {
    if (
      !latest.revisionFingerprint ||
      latest.revisionFingerprint !== options.currentRevisionFingerprint
    ) {
      return false;
    }
  }
  if (options?.requiredCriteria && options.requiredCriteria.length > 0) {
    const matchingPasses = liveReceipts.filter(
      (r) =>
        r.verdict === "pass" &&
        (!options.currentRevisionFingerprint ||
          r.revisionFingerprint === options.currentRevisionFingerprint),
    );
    const hasExplicitCriteria = matchingPasses.some(
      (r) =>
        (r.verifiedCriteria && r.verifiedCriteria.length > 0) ||
        (r.verifiedScopes && r.verifiedScopes.length > 0),
    );
    if (hasExplicitCriteria) {
      const covered = new Set<string>();
      for (const r of matchingPasses) {
        for (const c of r.verifiedCriteria ?? []) {
          covered.add(normalizeForCompare(c));
        }
        for (const s of r.verifiedScopes ?? []) {
          covered.add(normalizeForCompare(s));
        }
      }
      for (const req of options.requiredCriteria) {
        if (!covered.has(normalizeForCompare(req))) {
          return false;
        }
      }
    }
  }
  return true;
}

/**
 * Pure runtime transition enforcement: separates intelligence (what the LLM wants to pursue)
 * from enforcement (whether reopening, live delivery, independent verification, or objective
 * outcome gates are satisfied).
 */
export function validateWorkItemTransition(
  input: WorkTransitionValidationInput,
): WorkTransitionResult {
  const { existing, nextStatus } = input;

  // 0. Optimistic concurrency check when caller specifies expectedRevision.
  if (
    existing &&
    input.expectedRevision !== undefined &&
    existing.revision !== input.expectedRevision
  ) {
    return {
      ok: false,
      error: "revision_conflict",
      message: `Work item "${existing.id}" revision conflict: expected rev ${input.expectedRevision}, current is rev ${existing.revision}.`,
    };
  }

  const hasChangedStudyInputs = (item: WorkItem): boolean => {
    const existingEvidenceNorm = new Set(item.evidence.map(normalizeForCompare));
    const hasFreshEvidence = (input.newEvidence ?? []).some(
      (ev) => ev.trim().length > 0 && !existingEvidenceNorm.has(normalizeForCompare(ev)),
    );
    const candidateHyp = (input.newHypothesis ?? "").trim();
    const existingHypNorm = normalizeForCompare(item.hypothesis ?? "");
    const hasDifferentHypothesis =
      candidateHyp.length > 0 && normalizeForCompare(candidateHyp) !== existingHypNorm;
    const candidateInput = (input.newInput ?? "").trim();
    const hasFreshInput =
      candidateInput.length > 0 &&
      !existingEvidenceNorm.has(normalizeForCompare(candidateInput)) &&
      normalizeForCompare(candidateInput) !== existingHypNorm;
    return hasFreshEvidence || hasDifferentHypothesis || hasFreshInput;
  };

  // 1. Anti-Reopen Gate: closed rejected/already_covered items require genuinely new evidence, hypothesis, or input.
  if (
    existing &&
    REOPEN_GATED_STATUSES.has(existing.status) &&
    ACTIVE_WORK_ITEM_STATUSES.has(nextStatus)
  ) {
    if (!hasChangedStudyInputs(existing)) {
      const requirementNote = existing.reopenRequires
        ? ` Reopen condition: ${existing.reopenRequires}.`
        : "";
      return {
        ok: false,
        error: "reopen_requires_new_evidence",
        message: `Cannot reopen "${existing.title}" (${existing.id}) from "${existing.status}" to "${nextStatus}" without non-empty newEvidence, newInput, or a substantively different newHypothesis.${requirementNote}`,
      };
    }
  }

  // 1b. Exhausted Research Gate: repeating an exhausted study requires changed hypothesis, input, or evidence.
  if (
    existing?.researchExhausted &&
    (nextStatus === "investigating" || nextStatus === "discovered")
  ) {
    if (!hasChangedStudyInputs(existing)) {
      return {
        ok: false,
        error: "research_exhausted_requires_new_evidence",
        message: `Cannot repeat exhausted research study "${existing.title}" (${existing.id}) without a changed hypothesis, new input, or new evidence.`,
      };
    }
  }

  // 2. Live Delivery & Independent Verification Gates for `delivered` and `completed`.
  if (nextStatus === "delivered" || nextStatus === "completed") {
    const policy = input.policy ?? {};
    const requireLiveDelivery = policy.requireLiveDeliveryReceipt ?? true;
    const deliveryCheck = hasLiveDeliveryReceipt(
      {
        deliveryReceipts: existing?.deliveryReceipts ?? [],
        ...(existing?.prUrl ? { prUrl: existing.prUrl } : {}),
      },
      input.incomingDeliveries,
      input.nextPrUrl,
      policy.requireHostAttestation ? { requireHostAttestation: true } : undefined,
    );

    if (deliveryCheck.hasOnlySimulated) {
      return {
        ok: false,
        error: "simulated_delivery_rejected",
        message: `Cannot mark work item "${nextStatus}" using simulated/replayed delivery receipts. Execute and confirm live delivery first.`,
      };
    }

    if (requireLiveDelivery && !deliveryCheck.hasLive) {
      return {
        ok: false,
        error: "delivery_receipt_required",
        message: `Cannot transition to "${nextStatus}" without a recorded live delivery receipt (record via work.recordDelivery or complete a live external write/deliverable first).`,
      };
    }

    const criteria = input.nextSuccessCriteria ?? existing?.successCriteria ?? [];
    const requireVerify =
      policy.requireIndependentVerification === true ||
      (policy.requireIndependentVerification !== false && criteria.length > 0);
    if (requireVerify) {
      const currentRev = input.currentRevisionFingerprint ?? existing?.currentRevisionFingerprint;
      const hasAnyLivePass = hasLiveVerificationPass(
        existing?.verificationReceipts ?? [],
        input.incomingVerifications,
      );
      if (!hasAnyLivePass) {
        return {
          ok: false,
          error: "verification_required",
          message: `Cannot transition to "${nextStatus}" without a live independent verification pass (run a fresh verify check or record a live passing verification receipt first).`,
        };
      }
      if (
        currentRev &&
        !hasLiveVerificationPass(
          existing?.verificationReceipts ?? [],
          input.incomingVerifications,
          {
            currentRevisionFingerprint: currentRev,
            ...(input.requiredCriteria ? { requiredCriteria: input.requiredCriteria } : {}),
          },
        )
      ) {
        return {
          ok: false,
          error: "stale_verification_evidence",
          message: `Cannot transition to "${nextStatus}" using stale verification evidence; revalidate against current revision ${currentRev.slice(0, 16)}.`,
        };
      }
    }
  }

  // 3. Objective Outcome Gate for `completed` when required by crew policy or item observation requirement.
  if (
    nextStatus === "completed" &&
    (input.policy?.requireOutcomeForCompletion || existing?.requiresObservation)
  ) {
    const outcome = (input.nextMeasuredOutcome ?? existing?.measuredOutcome ?? "").trim();
    if (!outcome) {
      return {
        ok: false,
        error: "outcome_required_for_completion",
        message:
          'Cannot mark work item "completed" without a recorded measuredOutcome. Keep it in "measuring" until real-world impact is observed.',
      };
    }
  }

  return { ok: true };
}

const STAGE_RANK: Readonly<Record<WorkItemStatus, number>> = {
  verifying: 6,
  executing: 5,
  ready: 4,
  measuring: 3,
  investigating: 2,
  discovered: 1,
  delivered: 0,
  waiting: -1,
  blocked: -2,
  completed: -3,
  rejected: -4,
  already_covered: -5,
};

/**
 * Selects the highest-leverage actionable work items to advance next:
 * prioritizes finishing in-flight work (`verifying` -> `executing` -> `ready`) before
 * starting fresh discovery, then orders by explicit priority (5..1) and recency.
 */
export interface VerificationFreshnessReport {
  readonly status: "fresh" | "partial_stale" | "stale" | "unverified";
  readonly latestPass?: WorkVerificationReceipt;
  readonly reusableScopes: readonly string[];
  readonly staleScopes: readonly string[];
  readonly reason: string;
}

/**
 * Pure incremental verification check: determines whether a previous live verification pass
 * still holds for the current revision fingerprint, or which specific scopes were invalidated.
 */
export function evaluateVerificationFreshness(
  receipts: readonly WorkVerificationReceipt[],
  input: {
    readonly currentRevisionFingerprint?: string;
    readonly changedScopes?: readonly string[];
  },
): VerificationFreshnessReport {
  const live = receipts.filter((r) => r.provenance === "recorded");
  const latest = live.at(-1);
  if (!latest) {
    return {
      status: "unverified",
      reusableScopes: [],
      staleScopes: input.changedScopes ? [...input.changedScopes] : [],
      reason: "No live independent verification receipt recorded yet.",
    };
  }
  if (latest.verdict !== "pass") {
    return {
      status: "stale",
      reusableScopes: [],
      staleScopes: input.changedScopes ? [...input.changedScopes] : [],
      reason: `Latest live verification failed (${latest.verifier}): ${latest.summary}`,
    };
  }
  if (
    input.currentRevisionFingerprint &&
    latest.revisionFingerprint &&
    input.currentRevisionFingerprint === latest.revisionFingerprint
  ) {
    return {
      status: "fresh",
      latestPass: latest,
      reusableScopes: latest.verifiedScopes ? [...latest.verifiedScopes] : ["all"],
      staleScopes: [],
      reason: `Verification from ${latest.verifier} still matches unchanged revision ${latest.revisionFingerprint.slice(0, 12)}.`,
    };
  }
  const changed = (input.changedScopes ?? []).map((s) => s.trim()).filter(Boolean);
  const priorScopes = (latest.verifiedScopes ?? []).map((s) => s.trim()).filter(Boolean);
  if (changed.length > 0 && priorScopes.length > 0) {
    const changedSet = new Set(changed);
    const reusableScopes = priorScopes.filter((s) => !changedSet.has(s));
    const staleScopes = changed;
    if (reusableScopes.length > 0) {
      return {
        status: "partial_stale",
        latestPass: latest,
        reusableScopes,
        staleScopes,
        reason: `Only ${staleScopes.join(", ")} changed since passing verification; ${reusableScopes.join(", ")} remain valid and do not need full re-verification.`,
      };
    }
  }
  return {
    status: "stale",
    latestPass: latest,
    reusableScopes: [],
    staleScopes: changed,
    reason:
      input.currentRevisionFingerprint && latest.revisionFingerprint
        ? `Revision changed (${latest.revisionFingerprint.slice(0, 12)} -> ${input.currentRevisionFingerprint.slice(0, 12)}); re-verify affected changes.`
        : "Revision fingerprint unavailable; verify current state.",
  };
}

export function selectActionableWorkItems(
  items: readonly WorkItem[],
  limit = 5,
  nowMs?: number,
): readonly WorkItem[] {
  return [...items]
    .filter((item) => {
      if (item.status === "waiting") {
        return nowMs !== undefined && item.wakeAtMs !== undefined && item.wakeAtMs <= nowMs;
      }
      return !NON_ACTIONABLE_WORK_ITEM_STATUSES.has(item.status) && item.status !== "delivered";
    })
    .sort((a, b) => {
      const stageDiff = (STAGE_RANK[b.status] ?? 0) - (STAGE_RANK[a.status] ?? 0);
      if (stageDiff !== 0) {
        return stageDiff;
      }
      const prioDiff = (b.priority ?? 3) - (a.priority ?? 3);
      if (prioDiff !== 0) {
        return prioDiff;
      }
      return b.updatedAt.localeCompare(a.updatedAt);
    })
    .slice(0, Math.max(1, limit));
}
