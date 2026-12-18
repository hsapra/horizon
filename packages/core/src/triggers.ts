import { Cron } from "croner";
import type {
  EventTrigger,
  FleetProgramTrigger,
  MissedRunPolicy,
  SavedTimerEntry,
  ScheduleTrigger,
  ScheduleWindow,
  TriggerFilterValue,
  TriggerSource,
  WorkItemWaitSpec,
} from "./types.js";
import { type WorkItem, normalizeWorkItemStatus } from "./work-items.js";

const MIN_AFTER_SEC = 10;
const MAX_AFTER_SEC = 30 * 86_400;
const MIN_EVERY_SEC = 10;
const MAX_EVERY_SEC = 365 * 86_400;
const MAX_DEBOUNCE_SEC = 3_600;
const EPOCH_TIMESTAMP_THRESHOLD_SEC = 1_000_000_000;

const INTERNAL_SOURCES = new Set(["inbox", "nudge", "agent", "backlog", "operator"]);
const NON_WEBHOOK_SOURCES = new Set(["gmail", "slack"]);

export const MANUAL_TRIGGER: EventTrigger = {
  kind: "event",
  source: "operator",
  topic: "manual",
};

export function isInternalTriggerSource(source: string): boolean {
  return INTERNAL_SOURCES.has(source.trim().toLowerCase());
}

export function isScheduleTrigger(trigger: FleetProgramTrigger): trigger is ScheduleTrigger {
  return trigger.kind === "schedule";
}

export function isRecurringScheduleTrigger(trigger: ScheduleTrigger): boolean {
  return "every" in trigger || "cron" in trigger;
}

export function isManualTrigger(trigger: FleetProgramTrigger): boolean {
  return (
    trigger.kind === "event" &&
    typeof trigger.source === "string" &&
    trigger.source.trim().toLowerCase() === "operator" &&
    typeof trigger.topic === "string" &&
    trigger.topic.trim().toLowerCase() === "manual"
  );
}

export function sameScheduleTrigger(a: ScheduleTrigger, b: ScheduleTrigger): boolean {
  if (
    a.id !== b.id ||
    a.label !== b.label ||
    a.missedPolicy !== b.missedPolicy ||
    a.until !== b.until ||
    a.maxRuns !== b.maxRuns ||
    a.window?.startHour !== b.window?.startHour ||
    a.window?.endHour !== b.window?.endHour ||
    a.window?.tz !== b.window?.tz ||
    (a.window?.days ?? []).join(",") !== (b.window?.days ?? []).join(",")
  ) {
    return false;
  }
  if ("after" in a && "after" in b) return a.after === b.after;
  if ("every" in a && "every" in b) return a.every === b.every;
  if ("cron" in a && "cron" in b) return a.cron === b.cron && a.tz === b.tz;
  return false;
}

function trimStr(raw: unknown, maxLen?: number): string | undefined {
  if (typeof raw !== "string") return undefined;
  const clean = raw.trim();
  if (!clean) return undefined;
  return maxLen ? clean.slice(0, maxLen) : clean;
}

function clampSeconds(sec: number, min: number, max: number, fallback: number): number {
  return Number.isFinite(sec) ? Math.max(min, Math.min(max, Math.round(sec))) : fallback;
}

function isValidIanaTimezone(tz: unknown): tz is string {
  const clean = trimStr(tz);
  if (!clean) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

function isValidCronExpression(cron: string, tz: string): boolean {
  const cleanCron = cron.trim();
  const cleanTz = tz.trim();
  if (!cleanCron || !isValidIanaTimezone(cleanTz) || cleanCron.split(/\s+/).length !== 5) {
    return false;
  }
  try {
    const job = new Cron(cleanCron, { timezone: cleanTz, paused: true });
    const next = job.nextRun(new Date());
    job.stop();
    return next instanceof Date && Number.isFinite(next.getTime());
  } catch {
    return false;
  }
}

function isScalar(v: unknown): v is string | number | boolean {
  return typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function normalizeFilter(raw: unknown): Readonly<Record<string, TriggerFilterValue>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, TriggerFilterValue> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) continue;
    if (isScalar(v)) {
      out[key] = v;
    } else if (Array.isArray(v)) {
      const list = v.filter(isScalar);
      if (list.length > 0) out[key] = list;
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeWindow(raw: unknown): ScheduleWindow | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const { startHour, endHour } = rec;
  if (
    typeof startHour !== "number" ||
    typeof endHour !== "number" ||
    !Number.isInteger(startHour) ||
    !Number.isInteger(endHour) ||
    startHour < 0 ||
    startHour > 23 ||
    endHour < 1 ||
    endHour > 24 ||
    startHour >= endHour
  ) {
    return undefined;
  }
  const days = Array.isArray(rec.days)
    ? [
        ...new Set(
          rec.days.filter(
            (d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6,
          ),
        ),
      ].sort((a, b) => a - b)
    : undefined;
  const tz = isValidIanaTimezone(rec.tz) ? rec.tz.trim() : undefined;
  return {
    startHour,
    endHour,
    ...(days && days.length > 0 ? { days } : {}),
    ...(tz ? { tz } : {}),
  };
}

function normalizeScheduleBase(
  rec: Record<string, unknown>,
  id: string | undefined,
  label: string | undefined,
): {
  readonly id?: string;
  readonly label?: string;
  readonly window?: ScheduleWindow;
  readonly missedPolicy?: MissedRunPolicy;
  readonly until?: string;
  readonly maxRuns?: number;
} {
  const window = normalizeWindow(rec.window);
  const missedPolicy =
    rec.missedPolicy === "run_once" || rec.missedPolicy === "skip" ? rec.missedPolicy : undefined;
  const untilRaw = trimStr(rec.until);
  const untilMs = untilRaw ? Date.parse(untilRaw) : Number.NaN;
  const until = Number.isFinite(untilMs) ? new Date(untilMs).toISOString() : undefined;
  const maxRuns =
    typeof rec.maxRuns === "number" && Number.isFinite(rec.maxRuns) && rec.maxRuns >= 1
      ? Math.min(100_000, Math.floor(rec.maxRuns))
      : undefined;
  return {
    ...(id ? { id } : {}),
    ...(label ? { label } : {}),
    ...(window ? { window } : {}),
    ...(missedPolicy ? { missedPolicy } : {}),
    ...(until ? { until } : {}),
    ...(maxRuns !== undefined ? { maxRuns } : {}),
  };
}

/**
 * Rejects epoch timestamps (`>= 1e9`) for `after`/`every`, clamps relative delays,
 * and maps legacy persisted shapes (`work_item_stage`, `manual`, `intervalSec`, `webhook`, `slack`)
 * into canonical `event` | `schedule` triggers.
 */
export function normalizeTrigger(raw: unknown): FleetProgramTrigger | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const id = trimStr(rec.id);
  const label = trimStr(rec.label, 140);
  const meta = { ...(id ? { id } : {}), ...(label ? { label } : {}) };

  if (rec.kind === "work_item_stage") {
    const stage = normalizeWorkItemStatus(rec.stage);
    return stage
      ? { kind: "event", ...meta, source: "backlog", topic: "work_item.stage", filter: { stage } }
      : null;
  }
  if (rec.kind === "manual") {
    return { ...MANUAL_TRIGGER, ...meta };
  }
  if (rec.kind === "webhook" || rec.kind === "slack") {
    const entityKey = trimStr(rec.entityKey, 160);
    return {
      kind: "event",
      ...meta,
      source: rec.kind,
      topic: trimStr(rec.topic) ?? "*",
      ...(entityKey ? { entityKey } : {}),
    };
  }
  if (rec.kind === "event") {
    let source = trimStr(rec.source)?.toLowerCase();
    let topic = trimStr(rec.topic) ?? "*";
    if (!source && topic.startsWith("webhook.")) {
      const parts = topic.split(".");
      if (parts.length >= 3 && parts[1]) {
        source = parts[1].toLowerCase();
        topic = parts.slice(2).join(".");
      } else {
        source = "webhook";
      }
    }
    const entityKey = trimStr(rec.entityKey, 160);
    const filter = normalizeFilter(rec.filter);
    const debounceSec =
      typeof rec.debounceSec === "number" && Number.isFinite(rec.debounceSec) && rec.debounceSec > 0
        ? clampSeconds(rec.debounceSec, 1, MAX_DEBOUNCE_SEC, 1)
        : undefined;
    return {
      kind: "event",
      ...meta,
      source: (source ?? "webhook") as TriggerSource,
      topic,
      ...(entityKey ? { entityKey } : {}),
      ...(filter ? { filter } : {}),
      ...(debounceSec !== undefined ? { debounceSec } : {}),
    };
  }
  if (rec.kind === "schedule") {
    const base = normalizeScheduleBase(rec, id, label);
    if (typeof rec.after === "number" && Number.isFinite(rec.after) && rec.after > 0) {
      if (rec.after >= EPOCH_TIMESTAMP_THRESHOLD_SEC) return null;
      return {
        kind: "schedule",
        ...base,
        after: clampSeconds(rec.after, MIN_AFTER_SEC, MAX_AFTER_SEC, 300),
      };
    }
    const rawEvery =
      typeof rec.every === "number"
        ? rec.every
        : typeof rec.intervalSec === "number"
          ? rec.intervalSec
          : undefined;
    if (rawEvery !== undefined && Number.isFinite(rawEvery) && rawEvery > 0) {
      if (rawEvery >= EPOCH_TIMESTAMP_THRESHOLD_SEC) return null;
      return {
        kind: "schedule",
        ...base,
        every: clampSeconds(rawEvery, MIN_EVERY_SEC, MAX_EVERY_SEC, 3600),
      };
    }
    const cron = trimStr(rec.cron);
    if (cron) {
      const tz = isValidIanaTimezone(rec.tz) ? rec.tz.trim() : "UTC";
      return isValidCronExpression(cron, tz) ? { kind: "schedule", ...base, cron, tz } : null;
    }
  }
  return null;
}

export function normalizeTriggerList(raw: unknown): readonly FleetProgramTrigger[] {
  if (!Array.isArray(raw)) return [];
  const out: FleetProgramTrigger[] = [];
  for (const item of raw) {
    const norm = normalizeTrigger(item);
    if (norm) out.push(norm);
  }
  return out;
}

export function ensureWaitTriggerIds(
  workItemId: string,
  triggers: readonly FleetProgramTrigger[],
): readonly FleetProgramTrigger[] {
  const used = new Set<string>();
  let seq = 0;
  return triggers.map((trig) => {
    const cleanId = trimStr(trig.id);
    if (cleanId && !used.has(cleanId)) {
      used.add(cleanId);
      return cleanId === trig.id ? trig : { ...trig, id: cleanId };
    }
    while (used.has(`wi_${workItemId}_${seq}`)) seq += 1;
    const id = `wi_${workItemId}_${seq}`;
    used.add(id);
    seq += 1;
    return { ...trig, id };
  });
}

export function normalizeWorkItemWaits(raw: unknown): readonly WorkItemWaitSpec[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkItemWaitSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    const triggers = normalizeTriggerList(rec.triggers);
    if (triggers.length === 0) continue;
    const workItemId = trimStr(rec.workItemId);
    const entityKey = trimStr(rec.entityKey);
    const title = trimStr(rec.title, 140);
    out.push({
      ...(workItemId ? { workItemId } : {}),
      ...(entityKey ? { entityKey } : {}),
      ...(title ? { title } : {}),
      triggers,
    });
  }
  return out;
}

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function advanceIntoWindow(candidateMs: number, window: ScheduleWindow, defaultTz: string): number {
  const tz = isValidIanaTimezone(window.tz) ? window.tz : defaultTz;
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    hour12: false,
  }).formatToParts(new Date(candidateMs));
  const weekday = WEEKDAY_INDEX[parts.find((p) => p.type === "weekday")?.value ?? "Sun"] ?? 0;
  const hrRaw = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  const hour = hrRaw === 24 ? 0 : hrRaw;
  const dayAllowed = !window.days || window.days.length === 0 || window.days.includes(weekday);
  if (dayAllowed && hour >= window.startHour && hour < window.endHour) {
    return candidateMs;
  }
  const dowExpr = window.days && window.days.length > 0 ? window.days.join(",") : "*";
  const job = new Cron(`0 ${window.startHour} * * ${dowExpr}`, { timezone: tz, paused: true });
  const next = job.nextRun(new Date(candidateMs));
  job.stop();
  return next ? next.getTime() : candidateMs;
}

/**
 * Returns the next fire timestamp in epoch ms strictly after `fromMs`,
 * or `null` if the schedule has expired (`until`) or has no valid future fire time.
 */
export function computeNextTriggerFireMs(trigger: ScheduleTrigger, fromMs: number): number | null {
  let candidate: number;
  let defaultTz = "UTC";

  if ("after" in trigger && typeof trigger.after === "number") {
    candidate = fromMs + clampSeconds(trigger.after, MIN_AFTER_SEC, MAX_AFTER_SEC, 300) * 1000;
  } else if ("every" in trigger && typeof trigger.every === "number") {
    candidate = fromMs + clampSeconds(trigger.every, MIN_EVERY_SEC, MAX_EVERY_SEC, 3600) * 1000;
  } else if ("cron" in trigger && typeof trigger.cron === "string" && trigger.cron.trim()) {
    defaultTz = isValidIanaTimezone(trigger.tz) ? trigger.tz : "UTC";
    try {
      const job = new Cron(trigger.cron, { timezone: defaultTz, paused: true });
      const next = job.nextRun(new Date(fromMs));
      job.stop();
      if (!next) return null;
      candidate = next.getTime();
    } catch {
      return null;
    }
  } else {
    return null;
  }

  if (trigger.window) {
    candidate = advanceIntoWindow(candidate, trigger.window, defaultTz);
  }
  if (trigger.until) {
    const untilMs = Date.parse(trigger.until);
    if (Number.isFinite(untilMs) && candidate > untilMs) return null;
  }
  return candidate;
}

export interface IncomingTriggerEvent {
  readonly source: TriggerSource;
  readonly topic: string;
  readonly entityKey?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export function matchEventTrigger(trigger: EventTrigger, event: IncomingTriggerEvent): boolean {
  const trigSource = trimStr(trigger.source)?.toLowerCase();
  const evtSource = trimStr(event.source)?.toLowerCase();
  const trigTopic = trimStr(trigger.topic)?.toLowerCase();
  const evtTopic = trimStr(event.topic)?.toLowerCase();
  if (!trigSource || !evtSource || !trigTopic || !evtTopic) return false;

  const sourceMatches =
    trigSource === "*" ||
    trigSource === evtSource ||
    (trigSource === "webhook" &&
      !INTERNAL_SOURCES.has(evtSource) &&
      !NON_WEBHOOK_SOURCES.has(evtSource));
  if (!sourceMatches) return false;

  const qualified = `webhook.${evtSource}.${evtTopic}`;
  const topicMatches =
    trigTopic === "*" ||
    trigTopic === evtTopic ||
    trigTopic === qualified ||
    (trigTopic.endsWith(".*") &&
      (evtTopic.startsWith(trigTopic.slice(0, -1)) ||
        qualified.startsWith(trigTopic.slice(0, -1))));
  if (!topicMatches) return false;

  if (trigger.entityKey?.trim()) {
    const evtKey = event.entityKey?.trim();
    if (!evtKey || trigger.entityKey.trim().toLowerCase() !== evtKey.toLowerCase()) return false;
  }
  if (trigger.filter) {
    const payload = event.payload ?? {};
    for (const [field, expected] of Object.entries(trigger.filter)) {
      const actual = payload[field];
      const ok = Array.isArray(expected) ? expected.includes(actual as never) : actual === expected;
      if (!ok) return false;
    }
  }
  return true;
}

const TZ_ABBREV: Record<string, string> = {
  "America/Los_Angeles": "PT",
  "America/Vancouver": "PT",
  "America/New_York": "ET",
  "America/Toronto": "ET",
  "America/Chicago": "CT",
  "America/Denver": "MT",
  "Europe/London": "UK",
  UTC: "UTC",
  "Etc/UTC": "UTC",
};
const FULL_DAY_PLURALS = [
  "Sundays",
  "Mondays",
  "Tuesdays",
  "Wednesdays",
  "Thursdays",
  "Fridays",
  "Saturdays",
] as const;
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;

function formatTimezoneShort(tz: string, refMs = Date.now()): string {
  if (TZ_ABBREV[tz]) return TZ_ABBREV[tz];
  try {
    return (
      new Intl.DateTimeFormat("en-US", { timeZone: tz, timeZoneName: "short" })
        .formatToParts(new Date(refMs))
        .find((p) => p.type === "timeZoneName")?.value ?? tz
    );
  } catch {
    return "UTC";
  }
}

function formatHourMinute12(hour: number, minute: number): string {
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${hour >= 12 ? "PM" : "AM"}`;
}

function formatOrdinal(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) return `${day}th`;
  const suffix = ["th", "st", "nd", "rd"][day % 10] ?? "th";
  return `${day}${suffix}`;
}

function parseDayOfWeekField(raw: string): number[] | null {
  if (raw === "*") return null;
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range?.[1] && range[2]) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a > b || a < 0 || b > 7) return null;
      for (let d = a; d <= b; d += 1) out.add(d % 7);
      continue;
    }
    if (!/^\d$/.test(part)) return null;
    const d = Number(part);
    if (d < 0 || d > 7) return null;
    out.add(d % 7);
  }
  return [...out].sort((a, b) => a - b);
}

function formatCronPlainEnglish(cron: string, tz: string, nowMs = Date.now()): string {
  const parts = cron.trim().split(/\s+/);
  const tzLabel = formatTimezoneShort(tz, nowMs);
  if (parts.length === 5) {
    const [minStr = "*", hourStr = "*", domStr = "*", monStr = "*", dowStr = "*"] = parts;
    const min = /^\d+$/.test(minStr) ? Number(minStr) : Number.NaN;
    const hour = /^\d+$/.test(hourStr) ? Number(hourStr) : Number.NaN;
    if (min >= 0 && min < 60 && hour >= 0 && hour < 24) {
      const timeStr = `${formatHourMinute12(hour, min)} ${tzLabel}`;
      if (domStr === "*" && monStr === "*" && dowStr === "*") return `Daily at ${timeStr}`;
      if (domStr === "*" && monStr === "*") {
        const days = parseDayOfWeekField(dowStr);
        if (days?.length === 1 && days[0] !== undefined) {
          return `${FULL_DAY_PLURALS[days[0]]} at ${timeStr}`;
        }
        if (days?.join(",") === "1,2,3,4,5") return `Weekdays at ${timeStr}`;
        if (days?.join(",") === "0,6") return `Weekends at ${timeStr}`;
        if (days && days.length > 0)
          return `${days.map((d) => SHORT_DAYS[d]).join(", ")} at ${timeStr}`;
      }
      if (/^\d+$/.test(domStr) && monStr === "*" && dowStr === "*") {
        const dom = Number(domStr);
        if (dom >= 1 && dom <= 31) return `Monthly on the ${formatOrdinal(dom)} at ${timeStr}`;
      }
    }
    if (
      minStr === "0" &&
      /^\*\/(\d+)$/.test(hourStr) &&
      domStr === "*" &&
      monStr === "*" &&
      dowStr === "*"
    ) {
      const n = Number(hourStr.slice(2));
      return n === 1 ? "Every hour" : `Every ${n} hours`;
    }
    if (
      /^\*\/(\d+)$/.test(minStr) &&
      hourStr === "*" &&
      domStr === "*" &&
      monStr === "*" &&
      dowStr === "*"
    ) {
      const n = Number(minStr.slice(2));
      return n === 1 ? "Every minute" : `Every ${n} minutes`;
    }
  }
  const nextMs = computeNextTriggerFireMs({ kind: "schedule", cron, tz }, nowMs);
  return nextMs !== null
    ? `Next run ${formatDueTimestamp(nextMs, nowMs, tz)}`
    : "Scheduled routine";
}

function formatDurationPlainEnglish(seconds: number): string {
  const sec = Math.max(1, Math.round(seconds));
  if (sec < 60) return sec === 1 ? "1 second" : `${sec} seconds`;
  if (sec < 3600) {
    const mins = Math.round(sec / 60);
    return mins === 1 ? "1 minute" : `${mins} minutes`;
  }
  if (sec < 86_400) {
    const hrs = Number((sec / 3600).toFixed(1));
    return hrs === 1 ? "1 hour" : `${hrs} hours`;
  }
  const days = Number((sec / 86_400).toFixed(1));
  return days === 1 ? "1 day" : `${days} days`;
}

export function formatDueTimestamp(dueAtMs: number, nowMs = Date.now(), tz?: string): string {
  const tzOpt = isValidIanaTimezone(tz) ? { timeZone: tz } : {};
  const dueDate = new Date(dueAtMs);
  const dayFmt = new Intl.DateTimeFormat("en-US", {
    ...tzOpt,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const timeStr = new Intl.DateTimeFormat("en-US", {
    ...tzOpt,
    hour: "numeric",
    minute: "2-digit",
  }).format(dueDate);
  const suffix = tzOpt.timeZone ? ` ${formatTimezoneShort(tzOpt.timeZone, dueAtMs)}` : "";
  if (dayFmt.format(dueDate) === dayFmt.format(new Date(nowMs))) return `${timeStr}${suffix}`;
  if (dayFmt.format(dueDate) === dayFmt.format(new Date(nowMs + 86_400_000))) {
    return `tomorrow at ${timeStr}${suffix}`;
  }
  const datePart = new Intl.DateTimeFormat("en-US", {
    ...tzOpt,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(dueDate);
  return `${datePart} at ${timeStr}${suffix}`;
}

function formatDuePhrase(dueAtMs: number, nowMs: number, tz?: string): string {
  const formatted = formatDueTimestamp(dueAtMs, nowMs, tz);
  return formatted.includes(" at ") ? formatted : `at ${formatted}`;
}

function formatEntityLabel(entityKey?: string): string | null {
  const clean = trimStr(entityKey);
  if (!clean) return null;
  const pr = /(?:^|\/|:)pr\/(?:[^/]+\/[^/]+\/)?(\d+)$/i.exec(clean);
  if (pr?.[1]) return `PR #${pr[1]}`;
  const issue = /(?:^|\/|:)issue\/(?:[^/]+\/[^/]+\/)?(\d+)$/i.exec(clean);
  if (issue?.[1]) return `issue #${issue[1]}`;
  const branch = /(?:^|\/)branch\/(?:[^/]+\/[^/]+\/)?(.+)$/i.exec(clean);
  return branch?.[1] ? `branch ${branch[1]}` : clean;
}

const STATIC_SOURCE_PHRASES: Record<string, string> = {
  gmail: "a new email arrives",
  inbox: "you reply in Inbox",
  nudge: "a teammate nudges",
  agent: "a helper finishes",
  operator: "run manually",
  peer_crew: "a peer crew hands off work",
};

function formatEventTriggerPhrase(trigger: EventTrigger): string {
  if (trigger.label?.trim()) return trigger.label.trim();
  const src = trimStr(trigger.source)?.toLowerCase() ?? "webhook";
  const topic = trimStr(trigger.topic)?.toLowerCase() ?? "*";
  const entity = formatEntityLabel(trigger.entityKey);

  if (src === "github") {
    if (topic.includes("check")) return entity ? `${entity} checks finish` : "GitHub checks finish";
    if (topic.includes("review"))
      return entity ? `${entity} gets a review` : "a GitHub PR is reviewed";
    if (topic.includes("comment"))
      return entity ? `${entity} gets a comment` : "a GitHub comment is posted";
    if (topic.includes("pull_request"))
      return entity ? `${entity} is updated` : "a GitHub pull request updates";
    if (topic.includes("push"))
      return entity ? `commits are pushed to ${entity}` : "commits are pushed on GitHub";
    return entity ? `GitHub updates ${entity}` : "a GitHub event arrives";
  }
  if (src === "slack")
    return topic.includes("mention") ? "mentioned in Slack" : "a Slack message arrives";
  if (src === "linear") return entity ? `Linear updates ${entity}` : "a Linear issue updates";
  if (src === "backlog") {
    const stage = trimStr(trigger.filter?.stage);
    return stage ? `a task enters ${stage.replace(/_/g, " ")}` : "a task updates";
  }
  if (STATIC_SOURCE_PHRASES[src]) return STATIC_SOURCE_PHRASES[src];
  const sourceName = src.charAt(0).toUpperCase() + src.slice(1);
  return entity ? `${sourceName} updates ${entity}` : `a ${sourceName} event arrives`;
}

export function formatTriggerPlainEnglish(
  trigger: FleetProgramTrigger,
  opts?: { readonly dueAtMs?: number; readonly nowMs?: number },
): string {
  const nowMs = opts?.nowMs ?? Date.now();
  if (trigger.kind === "schedule") {
    if ("cron" in trigger && typeof trigger.cron === "string") {
      return formatCronPlainEnglish(trigger.cron, trigger.tz, nowMs);
    }
    if ("every" in trigger && typeof trigger.every === "number") {
      return `Every ${formatDurationPlainEnglish(trigger.every)}`;
    }
    if (opts?.dueAtMs !== undefined) return formatDuePhrase(opts.dueAtMs, nowMs);
    if ("after" in trigger && typeof trigger.after === "number") {
      return `in ${formatDurationPlainEnglish(trigger.after)}`;
    }
    return "Scheduled routine";
  }
  const phrase = formatEventTriggerPhrase(trigger);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

export function withTriggerLabel<T extends FleetProgramTrigger>(trigger: T): T {
  return trigger.label?.trim()
    ? trigger
    : ({ ...trigger, label: formatTriggerPlainEnglish(trigger) } as T);
}

export function formatTaskWakeSummary(
  item: Pick<WorkItem, "id" | "status" | "waitTriggers" | "waitingOn" | "blocker">,
  timers?: readonly Pick<SavedTimerEntry, "workItemId" | "triggerId" | "dueAt">[],
  nowMs = Date.now(),
): string | null {
  const waits = item.waitTriggers ?? [];
  const itemTimers = (timers ?? [])
    .filter((t) => t.workItemId === item.id)
    .sort((a, b) => a.dueAt - b.dueAt);

  if (waits.length === 0 && itemTimers.length === 0) {
    if (item.status === "waiting" && item.waitingOn?.trim())
      return `Waiting on ${item.waitingOn.trim()}`;
    if (item.status === "blocked" && item.blocker?.trim()) return `Blocked: ${item.blocker.trim()}`;
    return null;
  }

  const eventParts: string[] = [];
  const scheduleParts: string[] = [];
  for (const trig of waits) {
    if (trig.kind === "event") {
      const phrase = formatEventTriggerPhrase(trig);
      if (!eventParts.includes(phrase)) eventParts.push(phrase);
    } else if ("cron" in trig && typeof trig.cron === "string") {
      scheduleParts.push(formatCronPlainEnglish(trig.cron, trig.tz, nowMs));
    } else if ("every" in trig && typeof trig.every === "number") {
      scheduleParts.push(`every ${formatDurationPlainEnglish(trig.every)}`);
    } else if ("after" in trig && typeof trig.after === "number") {
      const match =
        (trig.id ? itemTimers.find((t) => t.triggerId === trig.id) : undefined) ?? itemTimers[0];
      scheduleParts.push(
        match
          ? formatDuePhrase(match.dueAt, nowMs)
          : `in ${formatDurationPlainEnglish(trig.after)}`,
      );
    }
  }
  if (scheduleParts.length === 0 && itemTimers[0]) {
    scheduleParts.push(formatDuePhrase(itemTimers[0].dueAt, nowMs));
  }
  if (eventParts.length > 0 && scheduleParts.length > 0) {
    return `Wakes when ${eventParts.join(" or ")}, or ${scheduleParts[0]}`;
  }
  if (eventParts.length > 0) return `Wakes when ${eventParts.join(" or ")}`;
  if (scheduleParts.length > 0) {
    const first = scheduleParts[0] ?? "";
    return /^(at |in |tomorrow |every )/i.test(first)
      ? `Wakes ${first}`
      : `Wakes ${first.charAt(0).toLowerCase()}${first.slice(1)}`;
  }
  return null;
}
