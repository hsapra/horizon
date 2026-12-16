import { describe, expect, it } from "vitest";
import {
  type WorkDeliveryReceipt,
  type WorkItem,
  type WorkVerificationReceipt,
  hasLiveDeliveryReceipt,
  hasLiveVerificationPass,
  isValidWorkItemStatus,
  normalizeWorkItemStatus,
  selectActionableWorkItems,
  validateWorkItemTransition,
} from "./work-items.js";

function makeWorkItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: "wi_test_1",
    title: "Monitor vendor regulatory bulletins",
    status: "investigating",
    objective: "Deliver verified weekly policy briefs to the legal inbox",
    evidence: ["Observed 3 unindexed agency updates in Q4"],
    unresolvedQuestions: [],
    triedApproaches: [],
    successCriteria: ["Primary source URLs verified independently"],
    verificationStatus: "unverified",
    verificationReceipts: [],
    deliveryReceipts: [],
    updatedAt: "2026-12-16T10:00:00.000Z",
    revision: 1,
    ...overrides,
  };
}

describe("Durable WorkItem lifecycle & runtime transition enforcement", () => {
  it("normalizes canonical and legacy statuses cleanly", () => {
    expect(normalizeWorkItemStatus("implementing")).toBe("executing");
    expect(normalizeWorkItemStatus("shipped")).toBe("delivered");
    expect(normalizeWorkItemStatus("VERIFYING")).toBe("verifying");
    expect(normalizeWorkItemStatus("measuring")).toBe("measuring");
    expect(normalizeWorkItemStatus("unknown_stage")).toBeNull();
    expect(isValidWorkItemStatus("implementing")).toBe(true);
    expect(isValidWorkItemStatus("shipped")).toBe(true);
    expect(isValidWorkItemStatus("bogus")).toBe(false);
  });

  it("blocks reopening rejected or already_covered items without genuinely new evidence or hypothesis", () => {
    const closed = makeWorkItem({
      status: "already_covered",
      hypothesis: "Automate first-attempt outreach",
      evidence: ["deliverable_cadence.py:607 already implements direct send"],
      reopenRequires: "Measured failure rate of the existing feature flag",
    });

    const blockedEmpty = validateWorkItemTransition({
      existing: closed,
      nextStatus: "investigating",
    });
    expect(blockedEmpty.ok).toBe(false);
    if (!blockedEmpty.ok) {
      expect(blockedEmpty.error).toBe("reopen_requires_new_evidence");
      expect(blockedEmpty.message).toContain("Measured failure rate");
    }

    // Duplicate evidence text (even with different casing/punctuation) must still be blocked
    const blockedDuplicate = validateWorkItemTransition({
      existing: closed,
      nextStatus: "executing",
      newEvidence: ["deliverable_cadence.py 607 already implements direct send!"],
    });
    expect(blockedDuplicate.ok).toBe(false);

    // Distinct new evidence unblocks cleanly
    const allowedEvidence = validateWorkItemTransition({
      existing: closed,
      nextStatus: "investigating",
      newEvidence: ["Flag rollout log shows 14% bounce rate when enabled on cohort B"],
    });
    expect(allowedEvidence.ok).toBe(true);

    // Distinct new hypothesis also unblocks cleanly
    const allowedHypothesis = validateWorkItemTransition({
      existing: closed,
      nextStatus: "ready",
      newHypothesis: "Fix cohort B flag preconditions instead of rebuilding outreach",
    });
    expect(allowedHypothesis.ok).toBe(true);
  });

  it("rejects simulated/replayed delivery receipts and requires live delivery + independent verification before delivered/completed", () => {
    const item = makeWorkItem({
      status: "executing",
      successCriteria: ["At least 2 authoritative source links verified"],
    });

    // 1. Missing delivery receipt
    const missingDelivery = validateWorkItemTransition({
      existing: item,
      nextStatus: "delivered",
    });
    expect(missingDelivery.ok).toBe(false);
    if (!missingDelivery.ok) {
      expect(missingDelivery.error).toBe("delivery_receipt_required");
    }

    // 2. Simulated/replayed receipt must be explicitly rejected as simulated_delivery_rejected
    const replayedDelivery: WorkDeliveryReceipt = {
      kind: "email",
      target: "legal@acme.com",
      summary: "Sent simulated regulatory digest",
      provenance: "replayed",
      recordedAt: "2026-12-16T11:00:00.000Z",
    };
    const simulatedRejected = validateWorkItemTransition({
      existing: item,
      nextStatus: "delivered",
      incomingDeliveries: [replayedDelivery],
    });
    expect(simulatedRejected.ok).toBe(false);
    if (!simulatedRejected.ok) {
      expect(simulatedRejected.error).toBe("simulated_delivery_rejected");
    }
    expect(hasLiveDeliveryReceipt(item, [replayedDelivery])).toEqual({
      hasLive: false,
      hasOnlySimulated: true,
    });

    // 3. Live delivery receipt without verification still fails verification_required when successCriteria exist
    const liveDelivery: WorkDeliveryReceipt = {
      kind: "email",
      target: "legal@acme.com",
      summary: "Sent weekly brief via Gmail",
      url: "https://mail.google.com/mail/u/0/#sent/msg_123",
      provenance: "recorded",
      recordedAt: "2026-12-16T11:05:00.000Z",
    };
    const missingVerify = validateWorkItemTransition({
      existing: item,
      nextStatus: "delivered",
      incomingDeliveries: [liveDelivery],
    });
    expect(missingVerify.ok).toBe(false);
    if (!missingVerify.ok) {
      expect(missingVerify.error).toBe("verification_required");
    }

    // 4. Replayed verification pass must NOT count as live verification
    const replayedVerify: WorkVerificationReceipt = {
      verifier: "Source Verifier",
      verdict: "pass",
      summary: "Simulated pass",
      provenance: "replayed",
      recordedAt: "2026-12-16T11:04:00.000Z",
    };
    expect(hasLiveVerificationPass([], [replayedVerify])).toBe(false);
    const replayedVerifyBlocked = validateWorkItemTransition({
      existing: item,
      nextStatus: "delivered",
      incomingDeliveries: [liveDelivery],
      incomingVerifications: [replayedVerify],
    });
    expect(replayedVerifyBlocked.ok).toBe(false);

    // 5. Latest live verification is "fail" -> still blocked even if an earlier live pass existed
    const livePass: WorkVerificationReceipt = {
      verifier: "Source Verifier",
      verdict: "pass",
      summary: "All links verified HTTP 200",
      provenance: "recorded",
      recordedAt: "2026-12-16T11:04:00.000Z",
    };
    const liveFail: WorkVerificationReceipt = {
      verifier: "Source Verifier",
      verdict: "fail",
      summary: "Link #2 returned 404 after edit",
      provenance: "recorded",
      recordedAt: "2026-12-16T11:04:30.000Z",
    };
    expect(hasLiveVerificationPass([livePass, liveFail])).toBe(false);

    // 6. Both live delivery AND latest live verification pass -> allowed!
    const allowed = validateWorkItemTransition({
      existing: item,
      nextStatus: "delivered",
      incomingDeliveries: [liveDelivery],
      incomingVerifications: [livePass],
    });
    expect(allowed.ok).toBe(true);
  });

  it("enforces requireOutcomeForCompletion policy when transitioning to completed", () => {
    const deliveredItem = makeWorkItem({
      status: "measuring",
      verificationStatus: "passed",
      verificationReceipts: [
        {
          verifier: "Independent Verifier",
          verdict: "pass",
          summary: "Verified",
          provenance: "recorded",
          recordedAt: "2026-12-16T11:00:00.000Z",
        },
      ],
      deliveryReceipts: [
        {
          kind: "message",
          target: "#ops",
          summary: "Posted weekly brief",
          provenance: "recorded",
          recordedAt: "2026-12-16T11:01:00.000Z",
        },
      ],
    });

    const missingOutcome = validateWorkItemTransition({
      existing: deliveredItem,
      nextStatus: "completed",
      policy: { requireOutcomeForCompletion: true },
    });
    expect(missingOutcome.ok).toBe(false);
    if (!missingOutcome.ok) {
      expect(missingOutcome.error).toBe("outcome_required_for_completion");
    }

    const withOutcome = validateWorkItemTransition({
      existing: deliveredItem,
      nextStatus: "completed",
      nextMeasuredOutcome: "Ops team confirmed 4 hours/week saved over 2 cycles",
      policy: { requireOutcomeForCompletion: true },
    });
    expect(withOutcome.ok).toBe(true);
  });

  it("prioritizes finishing in-flight work items over fresh discovery and excludes non-actionable stages", () => {
    const items: WorkItem[] = [
      makeWorkItem({ id: "wi_disc", status: "discovered", priority: 5 }),
      makeWorkItem({ id: "wi_done", status: "completed", priority: 5 }),
      makeWorkItem({ id: "wi_wait", status: "waiting", priority: 5 }),
      makeWorkItem({ id: "wi_deliv", status: "delivered", priority: 5 }),
      makeWorkItem({ id: "wi_exec_low", status: "executing", priority: 2 }),
      makeWorkItem({ id: "wi_exec_high", status: "executing", priority: 5 }),
      makeWorkItem({ id: "wi_verify", status: "verifying", priority: 3 }),
      makeWorkItem({ id: "wi_ready", status: "ready", priority: 4 }),
    ];

    const selected = selectActionableWorkItems(items, 5);
    expect(selected.map((i) => i.id)).toEqual([
      "wi_verify",
      "wi_exec_high",
      "wi_exec_low",
      "wi_ready",
      "wi_disc",
    ]);
  });
});
