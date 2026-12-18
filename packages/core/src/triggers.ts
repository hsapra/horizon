import { Cron } from "croner";
import type {
  EventTrigger,
  FleetProgramTrigger,
  MissedRunPolicy,
  ScheduleTrigger,
  ScheduleWindow,
  TriggerFilterValue,
  TriggerSource,
  WorkItemWaitSpec,
} from "./types.js";
import { type WorkItem, normalizeWorkItemStatus } from "./work-items.js";

export const MIN_AFTER_SEC = 10;
export const MAX_AFTER_SEC = 30 * 86_400;
export const MIN_EVERY_SEC = 10;
export const MAX_EVERY_SEC = 365 * 86_400;
export const MAX_DEBOUNCE_SEC = 3_600;

const INTERNAL_SOURCES = new Set(["inbox", "nudge", "agent", "backlog", "operator"]);

export function isScheduleTrigger(trigger: FleetProgramTrigger): trigger is ScheduleTrigger {
  return trigger.kind === "schedule";
}

export function isEventTrigger(trigger: FleetProgramTrigger): trigger is EventTrigger {
  return trigger.kind === "event";
}

export function isRecurringScheduleTrigger(trigger: ScheduleTrigger): boolean {
  return "every" in trigger || "cron" in trigger;
}

export function clampAfterSeconds(sec: number): number {
  if (!Number.isFinite(sec)) {
    return 300;
  }
  return Math.max(MIN_AFTER_SEC, Math.min(MAX_AFTER_SEC, Math.round(sec)));
}

export function clampEverySeconds(sec: number): number {
  if (!Number.isFinite(sec)) {
    return 3600;
  }
  return Math.max(MIN_EVERY_SEC, Math.min(MAX_EVERY_SEC, Math.round(sec)));
}

export function isValidIanaTimezone(tz: string): boolean {
  const clean = tz.trim();
  if (!clean) {
    return false;
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: clean });
    return true;
  } catch {
    return false;
  }
}

export function isValidCronExpression(cron: string, tz: string): boolean {
  const cleanCron = cron.trim();
  const cleanTz = tz.trim();
  if (!cleanCron || !isValidIanaTimezone(cleanTz)) {
    return false;
  }
  const fields = cleanCron.split(/\s+/);
  if (fields.length !== 5) {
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

function normalizeFilter(raw: unknown): Readonly<Record<string, TriggerFilterValue>> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const out: Record<string, TriggerFilterValue> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const key = k.trim();
    if (!key) {
      continue;
    }
    if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out[key] = v;
    } else if (Array.isArray(v)) {
      const list = v.filter(
        (item): item is string | number | boolean =>
          typeof item === "string" || typeof item === "number" || typeof item === "boolean",
      );
      if (list.length > 0) {
        out[key] = list;
      }
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function normalizeWindow(raw: unknown): ScheduleWindow | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const startHour =
    typeof rec.startHour === "number" && Number.isInteger(rec.startHour)
      ? rec.startHour
      : Number.NaN;
  const endHour =
    typeof rec.endHour === "number" && Number.isInteger(rec.endHour) ? rec.endHour : Number.NaN;
  if (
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
  const rawDays = Array.isArray(rec.days)
    ? [
        ...new Set(
          rec.days.filter(
            (d): d is number => typeof d === "number" && Number.isInteger(d) && d >= 0 && d <= 6,
          ),
        ),
      ].sort((a, b) => a - b)
    : undefined;
  const tz = typeof rec.tz === "string" && isValidIanaTimezone(rec.tz) ? rec.tz.trim() : undefined;
  return {
    startHour,
    endHour,
    ...(rawDays && rawDays.length > 0 ? { days: rawDays } : {}),
    ...(tz ? { tz } : {}),
  };
}

function normalizeMissedPolicy(raw: unknown): MissedRunPolicy | undefined {
  return raw === "run_once" || raw === "skip" ? raw : undefined;
}

function normalizeUntil(raw: unknown): string | undefined {
  if (typeof raw !== "string" || !raw.trim()) {
    return undefined;
  }
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function normalizeMaxRuns(raw: unknown): number | undefined {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 1) {
    return undefined;
  }
  return Math.min(100_000, Math.floor(raw));
}

function normalizeScheduleBase(rec: Record<string, unknown>): {
  readonly id?: string;
  readonly label?: string;
  readonly window?: ScheduleWindow;
  readonly missedPolicy?: MissedRunPolicy;
  readonly until?: string;
  readonly maxRuns?: number;
} {
  const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
  const label =
    typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 140) : undefined;
  const window = normalizeWindow(rec.window);
  const missedPolicy = normalizeMissedPolicy(rec.missedPolicy);
  const until = normalizeUntil(rec.until);
  const maxRuns = normalizeMaxRuns(rec.maxRuns);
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
 * Normalizes a raw trigger object into the single canonical `FleetProgramTrigger` union.
 * Rejects absolute timestamps for `after`/`every` and clamps relative delays server-side.
 * Also converts legacy persisted shapes (`work_item_stage`, `manual`, `intervalSec`, `webhook`, `slack`)
 * into the two canonical kinds (`event` | `schedule`).
 */
export function normalizeTrigger(raw: unknown): FleetProgramTrigger | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : undefined;
  const label =
    typeof rec.label === "string" && rec.label.trim() ? rec.label.trim().slice(0, 140) : undefined;

  // Legacy work_item_stage -> event(source: "backlog")
  if (rec.kind === "work_item_stage") {
    const stage = normalizeWorkItemStatus(rec.stage);
    if (!stage) {
      return null;
    }
    return {
      kind: "event",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      source: "backlog",
      topic: "work_item.stage",
      filter: { stage },
    };
  }

  // Legacy manual -> event(source: "operator")
  if (rec.kind === "manual") {
    return {
      kind: "event",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      source: "operator",
      topic: "manual",
    };
  }

  // Legacy FleetTriggerKind "webhook" | "slack" -> event
  if (rec.kind === "webhook" || rec.kind === "slack") {
    return {
      kind: "event",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      source: rec.kind,
      topic: typeof rec.topic === "string" && rec.topic.trim() ? rec.topic.trim() : "*",
      ...(typeof rec.entityKey === "string" && rec.entityKey.trim()
        ? { entityKey: rec.entityKey.trim() }
        : {}),
    };
  }

  if (rec.kind === "event") {
    let source =
      typeof rec.source === "string" && rec.source.trim()
        ? rec.source.trim().toLowerCase()
        : undefined;
    let topic = typeof rec.topic === "string" && rec.topic.trim() ? rec.topic.trim() : "*";

    // Normalize legacy "webhook.<source>.<topic>" topic strings when source was omitted
    if (!source && topic.startsWith("webhook.")) {
      const parts = topic.split(".");
      if (parts.length >= 3 && parts[1]) {
        source = parts[1].toLowerCase();
        topic = parts.slice(2).join(".");
      } else {
        source = "webhook";
      }
    }
    const finalSource: TriggerSource = source ?? "webhook";
    const entityKey =
      typeof rec.entityKey === "string" && rec.entityKey.trim()
        ? rec.entityKey.trim().slice(0, 160)
        : undefined;
    const filter = normalizeFilter(rec.filter);
    const debounceSec =
      typeof rec.debounceSec === "number" && Number.isFinite(rec.debounceSec) && rec.debounceSec > 0
        ? Math.max(1, Math.min(MAX_DEBOUNCE_SEC, Math.round(rec.debounceSec)))
        : undefined;
    return {
      kind: "event",
      ...(id ? { id } : {}),
      ...(label ? { label } : {}),
      source: finalSource,
      topic,
      ...(entityKey ? { entityKey } : {}),
      ...(filter ? { filter } : {}),
      ...(debounceSec !== undefined ? { debounceSec } : {}),
    };
  }

  if (rec.kind === "schedule") {
    const base = normalizeScheduleBase(rec);
    if (typeof rec.after === "number" && Number.isFinite(rec.after) && rec.after > 0) {
      // Guard against absolute timestamps mistakenly passed as `after` (e.g. epoch seconds > 1e9)
      if (rec.after >= 1_000_000_000) {
        return null;
      }
      return {
        kind: "schedule",
        ...base,
        after: clampAfterSeconds(rec.after),
      };
    }
    const rawEvery =
      typeof rec.every === "number"
        ? rec.every
        : typeof rec.intervalSec === "number"
          ? rec.intervalSec
          : undefined;
    if (rawEvery !== undefined && Number.isFinite(rawEvery) && rawEvery > 0) {
      if (rawEvery >= 1_000_000_000) {
        return null;
      }
      return {
        kind: "schedule",
        ...base,
        every: clampEverySeconds(rawEvery),
      };
    }
    if (typeof rec.cron === "string" && rec.cron.trim()) {
      const cron = rec.cron.trim();
      const tz = typeof rec.tz === "string" && isValidIanaTimezone(rec.tz) ? rec.tz.trim() : "UTC";
      if (!isValidCronExpression(cron, tz)) {
        return null;
      }
      return {
        kind: "schedule",
        ...base,
        cron,
        tz,
      };
    }
  }

  return null;
}

export function normalizeTriggerList(raw: unknown): readonly FleetProgramTrigger[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: FleetProgramTrigger[] = [];
  for (const item of raw) {
    const norm = normalizeTrigger(item);
    if (norm) {
      out.push(norm);
    }
  }
  return out;
}

export function normalizeWorkItemWaits(raw: unknown): readonly WorkItemWaitSpec[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkItemWaitSpec[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const triggers = normalizeTriggerList(rec.triggers);
    if (triggers.length === 0) {
      continue;
    }
    const workItemId =
      typeof rec.workItemId === "string" && rec.workItemId.trim()
        ? rec.workItemId.trim()
        : undefined;
    const entityKey =
      typeof rec.entityKey === "string" && rec.entityKey.trim() ? rec.entityKey.trim() : undefined;
    const title =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim().slice(0, 140)
        : undefined;
    out.push({
      ...(workItemId ? { workItemId } : {}),
      ...(entityKey ? { entityKey } : {}),
      ...(title ? { title } : {}),
      triggers,
    });
  }
  return out;
}

function localTimeParts(
  ms: number,
  tz: string,
): { readonly weekday: number; readonly hour: number } {
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    hour12: false,
  });
  const parts = fmt.formatToParts(new Date(ms));
  const weekdayMap: Record<string, number> = {
    Sun: 0,
    Mon: 1,
    Tue: 2,
    Wed: 3,
    Thu: 4,
    Fri: 5,
    Sat: 6,
  };
  const wdStr = parts.find((p) => p.type === "weekday")?.value ?? "Sun";
  const hrRaw = Number(parts.find((p) => p.type === "hour")?.value ?? "0");
  return {
    weekday: weekdayMap[wdStr] ?? 0,
    hour: hrRaw === 24 ? 0 : hrRaw,
  };
}

function advanceIntoWindow(candidateMs: number, window: ScheduleWindow, defaultTz: string): number {
  const tz = window.tz && isValidIanaTimezone(window.tz) ? window.tz : defaultTz;
  const parts = localTimeParts(candidateMs, tz);
  const dayAllowed =
    !window.days || window.days.length === 0 || window.days.includes(parts.weekday);
  if (dayAllowed && parts.hour >= window.startHour && parts.hour < window.endHour) {
    return candidateMs;
  }
  const dowExpr = window.days && window.days.length > 0 ? window.days.join(",") : "*";
  const job = new Cron(`0 ${window.startHour} * * ${dowExpr}`, { timezone: tz, paused: true });
  const next = job.nextRun(new Date(candidateMs));
  job.stop();
  return next ? next.getTime() : candidateMs;
}

/**
 * Computes the next fire timestamp (epoch ms) strictly after `fromMs` for a `ScheduleTrigger`.
 * Uses `croner` for calendar cron + IANA timezone/DST accuracy, honors active `window` and `until`.
 */
export function computeNextTriggerFireMs(trigger: ScheduleTrigger, fromMs: number): number | null {
  let candidate: number;
  let defaultTz = "UTC";

  if ("after" in trigger) {
    candidate = fromMs + clampAfterSeconds(trigger.after) * 1000;
  } else if ("every" in trigger) {
    candidate = fromMs + clampEverySeconds(trigger.every) * 1000;
  } else {
    defaultTz = isValidIanaTimezone(trigger.tz) ? trigger.tz : "UTC";
    try {
      const job = new Cron(trigger.cron, { timezone: defaultTz, paused: true });
      const next = job.nextRun(new Date(fromMs));
      job.stop();
      if (!next) {
        return null;
      }
      candidate = next.getTime();
    } catch {
      return null;
    }
  }

  if (trigger.window) {
    candidate = advanceIntoWindow(candidate, trigger.window, defaultTz);
  }

  if (trigger.until) {
    const untilMs = Date.parse(trigger.until);
    if (Number.isFinite(untilMs) && candidate > untilMs) {
      return null;
    }
  }

  return candidate;
}

export interface IncomingTriggerEvent {
  readonly source: TriggerSource;
  readonly topic: string;
  readonly entityKey?: string;
  readonly payload?: Readonly<Record<string, unknown>>;
}

function normalizeEntityKeyForMatch(key: string): string {
  return key.trim().toLowerCase();
}

function matchFilterValue(actual: unknown, expected: TriggerFilterValue): boolean {
  if (Array.isArray(expected)) {
    return expected.some((item) => item === actual);
  }
  return actual === expected;
}

/**
 * Deterministic typed matching for `EventTrigger` (source, topic, entityKey, filter).
 * Zero natural-language heuristics.
 */
export function matchEventTrigger(trigger: EventTrigger, event: IncomingTriggerEvent): boolean {
  const trigSource = trigger.source.trim().toLowerCase();
  const evtSource = event.source.trim().toLowerCase();

  const sourceMatches =
    trigSource === "*" ||
    trigSource === evtSource ||
    (trigSource === "webhook" && !INTERNAL_SOURCES.has(evtSource));
  if (!sourceMatches) {
    return false;
  }

  const trigTopic = trigger.topic.trim().toLowerCase();
  const evtTopic = event.topic.trim().toLowerCase();
  const qualifiedTopic = `webhook.${evtSource}.${evtTopic}`;
  const topicMatches =
    trigTopic === "*" ||
    trigTopic === evtTopic ||
    trigTopic === qualifiedTopic ||
    (trigTopic.endsWith(".*") &&
      (evtTopic.startsWith(trigTopic.slice(0, -1)) ||
        qualifiedTopic.startsWith(trigTopic.slice(0, -1))));
  if (!topicMatches) {
    return false;
  }

  if (trigger.entityKey?.trim()) {
    if (!event.entityKey?.trim()) {
      return false;
    }
    const trigKey = normalizeEntityKeyForMatch(trigger.entityKey);
    const evtKey = normalizeEntityKeyForMatch(event.entityKey);
    if (trigKey !== evtKey) {
      return false;
    }
  }

  if (trigger.filter) {
    const payload = event.payload ?? {};
    for (const [field, expected] of Object.entries(trigger.filter)) {
      if (!matchFilterValue(payload[field], expected)) {
        return false;
      }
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

export function formatTimezoneShort(tz: string, refMs = Date.now()): string {
  const mapped = TZ_ABBREV[tz];
  if (mapped) {
    return mapped;
  }
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      timeZoneName: "short",
    }).formatToParts(new Date(refMs));
    return parts.find((p) => p.type === "timeZoneName")?.value ?? tz;
  } catch {
    return "UTC";
  }
}

function formatHourMinute12(hour: number, minute: number): string {
  const suffix = hour >= 12 ? "PM" : "AM";
  const h12 = hour % 12 === 0 ? 12 : hour % 12;
  return `${h12}:${String(minute).padStart(2, "0")} ${suffix}`;
}

function formatOrdinal(day: number): string {
  const mod100 = day % 100;
  if (mod100 >= 11 && mod100 <= 13) {
    return `${day}th`;
  }
  const mod10 = day % 10;
  if (mod10 === 1) {
    return `${day}st`;
  }
  if (mod10 === 2) {
    return `${day}nd`;
  }
  if (mod10 === 3) {
    return `${day}rd`;
  }
  return `${day}th`;
}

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

function parseDayOfWeekField(raw: string): number[] | null {
  if (raw === "*") {
    return null;
  }
  const out = new Set<number>();
  for (const part of raw.split(",")) {
    const range = /^(\d)-(\d)$/.exec(part);
    if (range?.[1] && range[2]) {
      const a = Number(range[1]);
      const b = Number(range[2]);
      if (a <= b && a >= 0 && b <= 7) {
        for (let d = a; d <= b; d += 1) {
          out.add(d % 7);
        }
        continue;
      }
      return null;
    }
    if (/^\d$/.test(part)) {
      const d = Number(part);
      if (d >= 0 && d <= 7) {
        out.add(d % 7);
        continue;
      }
    }
    return null;
  }
  return [...out].sort((a, b) => a - b);
}

/**
 * Formats a 5-field cron + timezone into plain English (e.g. "Mondays at 9:00 AM PT").
 * Never exposes raw cron syntax in UI copy.
 */
export function formatCronPlainEnglish(cron: string, tz: string, nowMs = Date.now()): string {
  const parts = cron.trim().split(/\s+/);
  const tzLabel = formatTimezoneShort(tz, nowMs);
  if (parts.length === 5) {
    const [minStr = "*", hourStr = "*", domStr = "*", monStr = "*", dowStr = "*"] = parts;
    const min = /^\d+$/.test(minStr) ? Number(minStr) : Number.NaN;
    const hour = /^\d+$/.test(hourStr) ? Number(hourStr) : Number.NaN;
    if (
      Number.isInteger(min) &&
      Number.isInteger(hour) &&
      min >= 0 &&
      min < 60 &&
      hour >= 0 &&
      hour < 24
    ) {
      const timeStr = `${formatHourMinute12(hour, min)} ${tzLabel}`;
      if (domStr === "*" && monStr === "*" && dowStr === "*") {
        return `Daily at ${timeStr}`;
      }
      if (domStr === "*" && monStr === "*" && dowStr !== "*") {
        const days = parseDayOfWeekField(dowStr);
        if (days && days.length === 1 && days[0] !== undefined) {
          return `${FULL_DAY_PLURALS[days[0]]} at ${timeStr}`;
        }
        if (days && days.length === 5 && days.join(",") === "1,2,3,4,5") {
          return `Weekdays at ${timeStr}`;
        }
        if (days && days.length === 2 && days.join(",") === "0,6") {
          return `Weekends at ${timeStr}`;
        }
        if (days && days.length > 0) {
          return `${days.map((d) => SHORT_DAYS[d]).join(", ")} at ${timeStr}`;
        }
      }
      if (/^\d+$/.test(domStr) && monStr === "*" && dowStr === "*") {
        const dom = Number(domStr);
        if (dom >= 1 && dom <= 31) {
          return `Monthly on the ${formatOrdinal(dom)} at ${timeStr}`;
        }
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

  // Fallback: compute next concrete fire time so raw cron strings never appear in the UI
  const nextMs = computeNextTriggerFireMs({ kind: "schedule", cron, tz }, nowMs);
  if (nextMs !== null) {
    return `Next run ${formatDueTimestamp(nextMs, nowMs, tz)}`;
  }
  return "Scheduled routine";
}

export function formatDurationPlainEnglish(seconds: number): string {
  const sec = Math.max(1, Math.round(seconds));
  if (sec < 60) {
    return sec === 1 ? "1 second" : `${sec} seconds`;
  }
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
  const safeTz = tz && isValidIanaTimezone(tz) ? tz : undefined;
  const dueDate = new Date(dueAtMs);
  const nowDate = new Date(nowMs);
  const dayFmt = new Intl.DateTimeFormat("en-US", {
    ...(safeTz ? { timeZone: safeTz } : {}),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  const timeStr = new Intl.DateTimeFormat("en-US", {
    ...(safeTz ? { timeZone: safeTz } : {}),
    hour: "numeric",
    minute: "2-digit",
  }).format(dueDate);
  const tzSuffix = safeTz ? ` ${formatTimezoneShort(safeTz, dueAtMs)}` : "";
  if (dayFmt.format(dueDate) === dayFmt.format(nowDate)) {
    return `${timeStr}${tzSuffix}`;
  }
  const tomorrow = new Date(nowMs + 86_400_000);
  if (dayFmt.format(dueDate) === dayFmt.format(tomorrow)) {
    return `tomorrow at ${timeStr}${tzSuffix}`;
  }
  const datePart = new Intl.DateTimeFormat("en-US", {
    ...(safeTz ? { timeZone: safeTz } : {}),
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(dueDate);
  return `${datePart} at ${timeStr}${tzSuffix}`;
}

function formatEntityLabel(entityKey?: string): string | null {
  if (!entityKey?.trim()) {
    return null;
  }
  const clean = entityKey.trim();
  const prMatch = /(?:^|\/|:)pr\/(?:[^/]+\/[^/]+\/)?(\d+)$/i.exec(clean);
  if (prMatch?.[1]) {
    return `PR #${prMatch[1]}`;
  }
  const issueMatch = /(?:^|\/|:)issue\/(?:[^/]+\/[^/]+\/)?(\d+)$/i.exec(clean);
  if (issueMatch?.[1]) {
    return `issue #${issueMatch[1]}`;
  }
  const branchMatch = /(?:^|\/)branch\/(?:[^/]+\/[^/]+\/)?(.+)$/i.exec(clean);
  if (branchMatch?.[1]) {
    return `branch ${branchMatch[1]}`;
  }
  return clean;
}

export function formatEventTriggerPhrase(trigger: EventTrigger): string {
  if (trigger.label?.trim()) {
    return trigger.label.trim();
  }
  const src = trigger.source.trim().toLowerCase();
  const topic = trigger.topic.trim().toLowerCase();
  const entity = formatEntityLabel(trigger.entityKey);

  if (src === "github") {
    if (topic.includes("check")) {
      return entity ? `${entity} checks finish` : "GitHub checks finish";
    }
    if (topic.includes("review")) {
      return entity ? `${entity} gets a review` : "a GitHub PR is reviewed";
    }
    if (topic.includes("comment")) {
      return entity ? `${entity} gets a comment` : "a GitHub comment is posted";
    }
    if (topic.includes("pull_request")) {
      return entity ? `${entity} is updated` : "a GitHub pull request updates";
    }
    if (topic.includes("push")) {
      return entity ? `commits are pushed to ${entity}` : "commits are pushed on GitHub";
    }
    return entity ? `GitHub updates ${entity}` : "a GitHub event arrives";
  }
  if (src === "slack") {
    return topic.includes("mention") ? "mentioned in Slack" : "a Slack message arrives";
  }
  if (src === "gmail") {
    return "a new email arrives";
  }
  if (src === "linear") {
    return entity ? `Linear updates ${entity}` : "a Linear issue updates";
  }
  if (src === "inbox") {
    return "you reply in Inbox";
  }
  if (src === "nudge") {
    return "a teammate nudges";
  }
  if (src === "agent") {
    return "a helper finishes";
  }
  if (src === "backlog") {
    const stage = trigger.filter?.stage;
    if (typeof stage === "string" && stage.trim()) {
      return `a task enters ${stage.replace(/_/g, " ")}`;
    }
    return "a task updates";
  }
  if (src === "operator") {
    return "run manually";
  }
  if (src === "peer_crew") {
    return "a peer crew hands off work";
  }
  const sourceName = src.charAt(0).toUpperCase() + src.slice(1);
  return entity ? `${sourceName} updates ${entity}` : `a ${sourceName} event arrives`;
}

/**
 * Formats any `FleetProgramTrigger` into calm, plain English (zero cron syntax or enum names).
 */
export function formatTriggerPlainEnglish(
  trigger: FleetProgramTrigger,
  opts?: { readonly dueAtMs?: number; readonly nowMs?: number },
): string {
  const nowMs = opts?.nowMs ?? Date.now();
  if (trigger.kind === "schedule") {
    if ("cron" in trigger) {
      return formatCronPlainEnglish(trigger.cron, trigger.tz, nowMs);
    }
    if ("every" in trigger) {
      return `Every ${formatDurationPlainEnglish(trigger.every)}`;
    }
    if (opts?.dueAtMs !== undefined) {
      return `at ${formatDueTimestamp(opts.dueAtMs, nowMs)}`;
    }
    return `in ${formatDurationPlainEnglish(trigger.after)}`;
  }
  const phrase = formatEventTriggerPhrase(trigger);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

/**
 * Produces plain-English wake copy for a WorkItem in the crew Live tab,
 * e.g. "Wakes when PR #12 checks finish, or at 3:40 PM".
 */
export function formatTaskWakeSummary(
  item: Pick<WorkItem, "id" | "status" | "waitTriggers" | "waitingOn" | "blocker">,
  timers?: readonly {
    readonly workItemId?: string;
    readonly triggerId?: string;
    readonly dueAt: number;
  }[],
  nowMs = Date.now(),
): string | null {
  const waits = item.waitTriggers ?? [];
  const itemTimers = (timers ?? [])
    .filter((t) => t.workItemId === item.id)
    .sort((a, b) => a.dueAt - b.dueAt);

  if (waits.length === 0 && itemTimers.length === 0) {
    if (item.status === "waiting" && item.waitingOn?.trim()) {
      return `Waiting on ${item.waitingOn.trim()}`;
    }
    if (item.status === "blocked" && item.blocker?.trim()) {
      return `Blocked: ${item.blocker.trim()}`;
    }
    return null;
  }

  const eventParts: string[] = [];
  const scheduleParts: string[] = [];

  for (const trig of waits) {
    if (trig.kind === "event") {
      const phrase = formatEventTriggerPhrase(trig);
      if (!eventParts.includes(phrase)) {
        eventParts.push(phrase);
      }
    } else if ("cron" in trig) {
      scheduleParts.push(formatCronPlainEnglish(trig.cron, trig.tz, nowMs));
    } else if ("every" in trig) {
      scheduleParts.push(`every ${formatDurationPlainEnglish(trig.every)}`);
    } else {
      const matchingTimer = itemTimers[0];
      if (matchingTimer) {
        const formatted = formatDueTimestamp(matchingTimer.dueAt, nowMs);
        scheduleParts.push(formatted.includes(" at ") ? formatted : `at ${formatted}`);
      } else {
        scheduleParts.push(`in ${formatDurationPlainEnglish(trig.after)}`);
      }
    }
  }

  if (scheduleParts.length === 0 && itemTimers[0]) {
    const formatted = formatDueTimestamp(itemTimers[0].dueAt, nowMs);
    scheduleParts.push(formatted.includes(" at ") ? formatted : `at ${formatted}`);
  }

  if (eventParts.length > 0 && scheduleParts.length > 0) {
    return `Wakes when ${eventParts.join(" or ")}, or ${scheduleParts[0]}`;
  }
  if (eventParts.length > 0) {
    return `Wakes when ${eventParts.join(" or ")}`;
  }
  if (scheduleParts.length > 0) {
    const first = scheduleParts[0] ?? "";
    if (/^(at |in |tomorrow |every )/i.test(first)) {
      return `Wakes ${first}`;
    }
    return `Wakes ${first.charAt(0).toLowerCase()}${first.slice(1)}`;
  }
  return null;
}
