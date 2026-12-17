import {
  type Crew,
  type CrewRunStatus,
  type InboxItem,
  type ToolBlockerVerdict,
  type WorkItem,
  selectActionableWorkItems,
} from "@horizon/core";

type CrewParkReason = Exclude<CrewRunStatus, "progressed">;

export interface ParkedScopeRecord {
  readonly reason: CrewParkReason;
  readonly parkedAtMs: number;
  readonly retryAtMs: number | null;
  readonly waitingInboxItemIds: readonly string[];
  readonly parkedWorkItemIds: readonly string[];
  readonly parkedEntityKeys: readonly string[];
  readonly knownActionableRevisions: Readonly<Record<string, number>>;
  readonly seenNudges: readonly string[];
  readonly sourceSessionId: string;
  readonly detail?: string;
}

export interface CrewParkState {
  readonly crew: ParkedScopeRecord;
}

export type CrewScheduleAction =
  | { readonly mode: "normal"; readonly delayMs?: number }
  | { readonly mode: "parked_retry"; readonly retryAtMs: number }
  | { readonly mode: "backoff"; readonly delayMs: number }
  | { readonly mode: "wake"; readonly delayMs?: number }
  | { readonly mode: "none" };

export type CrewDispatchDecision =
  | {
      readonly action: "skip_parked";
      readonly retryAtMs: number | null;
      readonly busPayload: Readonly<Record<string, unknown>>;
    }
  | {
      readonly action: "run";
      readonly resumingFromPark: boolean;
      readonly resumedPayload?: Readonly<Record<string, unknown>>;
    };

export interface PostRunParkTransition {
  readonly nextParkState: CrewParkState | null;
  readonly parkedPayload?: Readonly<Record<string, unknown>>;
  readonly nextSchedule: CrewScheduleAction;
  readonly shouldPauseSandbox: boolean;
}

function isParkingStatus(status: string): status is CrewParkReason {
  return status === "blocked" || status === "waiting" || status === "needs_human_input";
}

function uniqueStrings(values: readonly (string | undefined)[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const val of values) {
    const clean = typeof val === "string" ? val.trim() : "";
    if (!clean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function normalizeCrewNudges(nudges: readonly string[] | undefined): readonly string[] {
  return uniqueStrings(nudges ?? []);
}

function computeParkRetryDelayMs(reason: CrewParkReason, nextCheckSeconds: number): number {
  const fallbackSec = reason === "waiting" ? 180 : 300;
  const sec =
    typeof nextCheckSeconds === "number" &&
    Number.isFinite(nextCheckSeconds) &&
    nextCheckSeconds > 0
      ? nextCheckSeconds
      : fallbackSec;
  return Math.max(30_000, Math.round(sec * 1_000));
}

function parseStringList(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  return uniqueStrings(raw.filter((v): v is string => typeof v === "string"));
}

function parseRevisionMap(raw: unknown): Readonly<Record<string, number>> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {};
  }
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k.trim() && typeof v === "number" && Number.isFinite(v) && v >= 0) {
      out[k] = v;
    }
  }
  return out;
}

function parseParkedScopeRecord(raw: unknown): ParkedScopeRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  if (typeof rec.reason !== "string" || !isParkingStatus(rec.reason)) {
    return null;
  }
  if (typeof rec.parkedAtMs !== "number" || !Number.isFinite(rec.parkedAtMs)) {
    return null;
  }
  const retryAtMs =
    rec.retryAtMs === null
      ? null
      : typeof rec.retryAtMs === "number" && Number.isFinite(rec.retryAtMs)
        ? rec.retryAtMs
        : null;
  const sourceSessionId =
    typeof rec.sourceSessionId === "string" && rec.sourceSessionId.trim()
      ? rec.sourceSessionId.trim()
      : "unknown";
  const detail =
    typeof rec.detail === "string" && rec.detail.trim() ? rec.detail.trim() : undefined;
  return {
    reason: rec.reason,
    parkedAtMs: rec.parkedAtMs,
    retryAtMs,
    waitingInboxItemIds: parseStringList(rec.waitingInboxItemIds),
    parkedWorkItemIds: parseStringList(rec.parkedWorkItemIds),
    parkedEntityKeys: parseStringList(rec.parkedEntityKeys),
    knownActionableRevisions: parseRevisionMap(rec.knownActionableRevisions),
    seenNudges: parseStringList(rec.seenNudges),
    sourceSessionId,
    ...(detail ? { detail } : {}),
  };
}

export function parseCrewParkState(raw: unknown): CrewParkState | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const crew = parseParkedScopeRecord(rec.crew);
  return crew ? { crew } : null;
}

function buildParkedScopeRecord(input: {
  readonly reason: CrewParkReason;
  readonly parkedAtMs: number;
  readonly nextCheckSeconds: number;
  readonly waitingInboxItemIds: readonly string[];
  readonly backlogItems: readonly WorkItem[];
  readonly triggerEntityKey?: string;
  readonly focusEntityKey?: string;
  readonly seenNudges: readonly string[];
  readonly sourceSessionId: string;
  readonly detail?: string;
}): ParkedScopeRecord {
  const waitingInboxItemIds = uniqueStrings(input.waitingInboxItemIds);
  const blockedOrWaiting = input.backlogItems.filter(
    (item) => item.status === "blocked" || item.status === "waiting",
  );
  const parkedWorkItemIds = uniqueStrings(blockedOrWaiting.map((item) => item.id));
  const parkedEntityKeys = uniqueStrings([
    input.triggerEntityKey,
    input.focusEntityKey,
    ...blockedOrWaiting.map((item) => item.entityKey),
  ]);
  const actionable = selectActionableWorkItems(input.backlogItems, 50);
  const knownActionableRevisions: Record<string, number> = {};
  for (const item of actionable) {
    knownActionableRevisions[item.id] = item.revision;
  }
  const isWaitingOnOpenInbox =
    input.reason === "needs_human_input" && waitingInboxItemIds.length > 0;
  const retryAtMs = isWaitingOnOpenInbox
    ? null
    : input.parkedAtMs + computeParkRetryDelayMs(input.reason, input.nextCheckSeconds);
  const cleanDetail = input.detail?.trim();
  return {
    reason: input.reason,
    parkedAtMs: input.parkedAtMs,
    retryAtMs,
    waitingInboxItemIds,
    parkedWorkItemIds,
    parkedEntityKeys,
    knownActionableRevisions,
    seenNudges: normalizeCrewNudges(input.seenNudges),
    sourceSessionId: input.sourceSessionId,
    ...(cleanDetail ? { detail: cleanDetail.slice(0, 300) } : {}),
  };
}

function scheduleForPark(retryAtMs: number | null): CrewScheduleAction {
  return retryAtMs !== null ? { mode: "parked_retry", retryAtMs } : { mode: "none" };
}

function isTriggerRelevantToPark(record: ParkedScopeRecord, triggerEntityKey?: string): boolean {
  const cleanKey = triggerEntityKey?.trim();
  if (!cleanKey || record.parkedEntityKeys.length === 0) {
    return true;
  }
  return record.parkedEntityKeys.includes(cleanKey);
}

export function evaluateCrewDispatch(input: {
  readonly parkState: CrewParkState | null;
  readonly crew: Crew;
  readonly inbox: readonly InboxItem[];
  readonly backlogItems: readonly WorkItem[];
  readonly hasTrigger: boolean;
  readonly triggerEntityKey?: string;
  readonly nowMs: number;
}): CrewDispatchDecision {
  if (!input.parkState) {
    return { action: "run", resumingFromPark: false };
  }
  const record = input.parkState.crew;
  if (input.hasTrigger) {
    const triggerKey = input.triggerEntityKey?.trim();
    if (!isTriggerRelevantToPark(record, triggerKey)) {
      return { action: "run", resumingFromPark: false };
    }
    return {
      action: "run",
      resumingFromPark: true,
      resumedPayload: {
        reason: record.reason,
        resumeReason: "inbound_trigger",
        ...(triggerKey ? { entityKey: triggerKey } : {}),
      },
    };
  }

  let resumeReason: "inbox_answered" | "new_nudge" | "new_actionable_work" | "retry_due" | null =
    null;
  if (record.waitingInboxItemIds.length > 0) {
    const openInboxIds = new Set(
      input.inbox
        .filter((item) => item.crewId === input.crew.id && item.status === "open")
        .map((item) => item.id),
    );
    if (record.waitingInboxItemIds.some((id) => !openInboxIds.has(id))) {
      resumeReason = "inbox_answered";
    }
  }
  if (!resumeReason) {
    const seenNudges = new Set(record.seenNudges);
    if (normalizeCrewNudges(input.crew.nudges).some((nudge) => !seenNudges.has(nudge))) {
      resumeReason = "new_nudge";
    }
  }
  if (!resumeReason) {
    const actionable = selectActionableWorkItems(input.backlogItems, 50);
    if (
      actionable.some((item) => {
        const prevRev = record.knownActionableRevisions[item.id];
        return prevRev === undefined || item.revision > prevRev;
      })
    ) {
      resumeReason = "new_actionable_work";
    }
  }
  if (!resumeReason && record.retryAtMs !== null && input.nowMs >= record.retryAtMs) {
    resumeReason = "retry_due";
  }

  if (!resumeReason) {
    return {
      action: "skip_parked",
      retryAtMs: record.retryAtMs,
      busPayload: {
        reason: record.reason,
        retryAtMs: record.retryAtMs,
        waitingInboxItemIds: record.waitingInboxItemIds,
      },
    };
  }
  return {
    action: "run",
    resumingFromPark: true,
    resumedPayload: { reason: record.reason, resumeReason },
  };
}

export function computePostRunParkTransition(input: {
  readonly initialParkState: CrewParkState | null;
  readonly runStatus: CrewRunStatus;
  readonly toolBlockerVerdicts?: readonly ToolBlockerVerdict[];
  readonly nextCheckSeconds: number;
  readonly summary: string;
  readonly sessionId: string;
  readonly triggerEntityKey?: string;
  readonly focusEntityKey?: string;
  readonly waitingInboxItemIds: readonly string[];
  readonly backlogItems: readonly WorkItem[];
  readonly seenNudges: readonly string[];
  readonly finishedAtMs: number;
}): PostRunParkTransition {
  const hasUnsupportedBlockers = Boolean(
    input.toolBlockerVerdicts?.some((verdict) => !verdict.supported),
  );
  const parkReason =
    !hasUnsupportedBlockers && isParkingStatus(input.runStatus) ? input.runStatus : null;
  const triggerEntityKey = input.triggerEntityKey?.trim();

  if (parkReason !== null) {
    const hasOtherActionableWork =
      Boolean(triggerEntityKey) &&
      selectActionableWorkItems(input.backlogItems, 50).some(
        (item) => item.entityKey?.trim() !== triggerEntityKey,
      );
    if (triggerEntityKey && !input.initialParkState && hasOtherActionableWork) {
      return {
        nextParkState: null,
        nextSchedule: { mode: "normal" },
        shouldPauseSandbox: true,
      };
    }

    const parkRecord = buildParkedScopeRecord({
      reason: parkReason,
      parkedAtMs: input.finishedAtMs,
      nextCheckSeconds: input.nextCheckSeconds,
      waitingInboxItemIds: input.waitingInboxItemIds,
      backlogItems: input.backlogItems,
      ...(triggerEntityKey ? { triggerEntityKey } : {}),
      ...(input.focusEntityKey ? { focusEntityKey: input.focusEntityKey } : {}),
      seenNudges: input.seenNudges,
      sourceSessionId: input.sessionId,
      detail: input.summary,
    });
    return {
      nextParkState: { crew: parkRecord },
      parkedPayload: {
        scope: "crew",
        reason: parkRecord.reason,
        retryAtMs: parkRecord.retryAtMs,
        waitingInboxItemIds: parkRecord.waitingInboxItemIds,
        parkedWorkItemIds: parkRecord.parkedWorkItemIds,
        parkedEntityKeys: parkRecord.parkedEntityKeys,
      },
      nextSchedule: scheduleForPark(parkRecord.retryAtMs),
      shouldPauseSandbox: true,
    };
  }

  if (
    triggerEntityKey &&
    input.initialParkState &&
    !isTriggerRelevantToPark(input.initialParkState.crew, triggerEntityKey)
  ) {
    return {
      nextParkState: input.initialParkState,
      nextSchedule: scheduleForPark(input.initialParkState.crew.retryAtMs),
      shouldPauseSandbox: false,
    };
  }

  return {
    nextParkState: null,
    nextSchedule: { mode: "normal" },
    shouldPauseSandbox: false,
  };
}

export function computeErrorParkTransition(input: {
  readonly initialParkState: CrewParkState | null;
  readonly hasTrigger: boolean;
  readonly triggerEntityKey?: string;
  readonly backoffMs: number;
}): {
  readonly nextParkState: CrewParkState | null;
  readonly nextSchedule: CrewScheduleAction;
} {
  if (
    input.hasTrigger &&
    input.initialParkState &&
    !isTriggerRelevantToPark(input.initialParkState.crew, input.triggerEntityKey)
  ) {
    return {
      nextParkState: input.initialParkState,
      nextSchedule: scheduleForPark(input.initialParkState.crew.retryAtMs),
    };
  }
  return {
    nextParkState: null,
    nextSchedule: { mode: "backoff", delayMs: input.backoffMs },
  };
}

export function mergeInboxItemsForCrew(
  existingInbox: readonly InboxItem[],
  crewId: string,
  candidates: readonly InboxItem[],
): {
  readonly mergedInbox: readonly InboxItem[];
  readonly freshInboxItems: readonly InboxItem[];
  readonly touchedOpenItemIds: readonly string[];
  readonly reboundPendingWriteIds: readonly { readonly fromId: string; readonly toId: string }[];
} {
  let mergedInbox = [...existingInbox];
  const freshInboxItems: InboxItem[] = [];
  const touchedOpenItemIds: string[] = [];
  const reboundPendingWriteIds: { readonly fromId: string; readonly toId: string }[] = [];

  for (const candidate of candidates) {
    const normEntity = candidate.contextEntity.trim().toLowerCase();
    const normTitle = candidate.title.trim().toLowerCase();
    const matchIdx = mergedInbox.findIndex((existing) => {
      if (existing.crewId !== crewId || existing.status !== "open") {
        return false;
      }
      if (existing.category !== candidate.category) {
        return false;
      }
      const existingEntity = existing.contextEntity.trim().toLowerCase();
      if (normEntity && existingEntity === normEntity) {
        return true;
      }
      const existingTitle = existing.title.trim().toLowerCase();
      if (normTitle && existingTitle === normTitle) {
        return true;
      }
      return candidate.category === "known_unknown" && !normEntity && !existingEntity;
    });

    if (matchIdx >= 0) {
      const existing = mergedInbox[matchIdx];
      if (existing) {
        mergedInbox = mergedInbox.map((item, idx) =>
          idx === matchIdx
            ? {
                ...existing,
                title: candidate.title,
                summary: candidate.summary,
                proposedAction: candidate.proposedAction,
                createdAt: candidate.createdAt,
                ...(candidate.pausedBy ? { pausedBy: candidate.pausedBy } : {}),
                ...(candidate.sourceSessionId
                  ? { sourceSessionId: candidate.sourceSessionId }
                  : {}),
                ...(candidate.sourceEventSeq !== undefined
                  ? { sourceEventSeq: candidate.sourceEventSeq }
                  : {}),
                ...(candidate.previewDiff ? { previewDiff: candidate.previewDiff } : {}),
              }
            : item,
        );
        touchedOpenItemIds.push(existing.id);
        reboundPendingWriteIds.push({ fromId: candidate.id, toId: existing.id });
      }
      continue;
    }

    freshInboxItems.push(candidate);
    touchedOpenItemIds.push(candidate.id);
    mergedInbox = [candidate, ...mergedInbox];
  }

  return {
    mergedInbox,
    freshInboxItems,
    touchedOpenItemIds: uniqueStrings(touchedOpenItemIds),
    reboundPendingWriteIds,
  };
}
