import type {
  FieldProvenanceEntry,
  FieldProvenanceKind,
  ReplayForkMetadata,
  SessionRecord,
  TraceEvent,
} from "@horizon/core";

/** Recursively tags every JSON leaf with its pointer path and provenance origin. */
export function buildFieldProvenance(
  value: unknown,
  kind: FieldProvenanceKind,
  meta?: { readonly sourceEventSeq?: number; readonly confidence?: number },
  basePath = "",
): readonly FieldProvenanceEntry[] {
  if (value === null || typeof value !== "object") {
    return [
      {
        path: basePath || "/",
        kind,
        ...(meta?.sourceEventSeq !== undefined ? { sourceEventSeq: meta.sourceEventSeq } : {}),
        ...(meta?.confidence !== undefined ? { confidence: meta.confidence } : {}),
      },
    ];
  }
  if (Array.isArray(value)) {
    return value.length === 0
      ? [{ path: basePath || "/", kind }]
      : value.flatMap((item, idx) => buildFieldProvenance(item, kind, meta, `${basePath}/${idx}`));
  }
  const entries = Object.entries(value as Record<string, unknown>);
  return entries.length === 0
    ? [{ path: basePath || "/", kind }]
    : entries.flatMap(([k, v]) => buildFieldProvenance(v, kind, meta, `${basePath}/${k}`));
}

export function stableToolKey(tool: string, args: Record<string, unknown>): string {
  const sorted: Record<string, unknown> = {};
  for (const k of Object.keys(args).sort()) {
    sorted[k] = args[k];
  }
  return `${tool}:${JSON.stringify(sorted)}`;
}

export interface IndexedRecordedHistory {
  readonly allowedHistory: readonly TraceEvent[];
  readonly exactReadIndex: ReadonlyMap<string, { readonly result: unknown; readonly seq: number }>;
}

/**
 * Indexes recorded sessions while enforcing:
 * 1. ADR 0004 personal-scope privacy floor (`scope: "personal"` excluded unless `allowPersonal`).
 * 2. Strict causal fork boundary: when `fork` is provided, sessions that started AFTER the forked
 *    session and events strictly after `fork.forkEventSeq` on the forked session are excluded so
 *    zero future-session leakage can contaminate paired replay.
 */
export function indexRecordedHistory(
  sessions: readonly SessionRecord[],
  allowPersonal: boolean,
  fork?: ReplayForkMetadata,
): IndexedRecordedHistory {
  const allowedHistory: TraceEvent[] = [];
  const exactReadIndex = new Map<string, { readonly result: unknown; readonly seq: number }>();

  const forkedSession = fork?.forkedFromSessionId
    ? sessions.find((s) => s.sessionId === fork.forkedFromSessionId)
    : undefined;
  const maxSessionStartMs = forkedSession?.startedAtMs;

  for (const session of sessions) {
    if (session.scope === "personal" && !allowPersonal) {
      continue;
    }
    if (
      maxSessionStartMs !== undefined &&
      session.sessionId !== forkedSession?.sessionId &&
      session.startedAtMs > maxSessionStartMs
    ) {
      continue;
    }
    const maxEventSeq =
      fork?.forkedFromSessionId === session.sessionId && fork.forkEventSeq > 0
        ? fork.forkEventSeq
        : undefined;
    for (const evt of session.events) {
      if (maxEventSeq !== undefined && evt.seq > maxEventSeq) {
        continue;
      }
      const isPersonal =
        (evt.kind === "tool_call" || evt.kind === "inbound_trigger") && evt.scope === "personal";
      if (isPersonal && !allowPersonal) {
        continue;
      }
      allowedHistory.push(evt);
      if (evt.kind === "tool_call" && evt.effect === "read") {
        exactReadIndex.set(stableToolKey(evt.tool, evt.args), {
          result: evt.result,
          seq: evt.seq,
        });
      }
    }
  }

  return { allowedHistory, exactReadIndex };
}

/** Tier-3 token evidence search across service-scope recorded history. */
export function searchHistoryEvidence(
  allowedHistory: readonly TraceEvent[],
  tool: string,
  args: Record<string, unknown>,
): Record<string, unknown>[] {
  const tokens = Object.values(args)
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .map((s) => s.toLowerCase());
  const hits: Record<string, unknown>[] = [];

  for (const evt of allowedHistory) {
    if (evt.kind === "tool_call") {
      const hay = JSON.stringify({
        tool: evt.tool,
        args: evt.args,
        result: evt.result,
      }).toLowerCase();
      if (
        (tokens.length > 0 && tokens.some((t) => hay.includes(t))) ||
        (tokens.length === 0 && evt.tool === tool)
      ) {
        hits.push({ tool: evt.tool, args: evt.args, result: evt.result, seq: evt.seq });
      }
    } else if (evt.kind === "inbound_trigger" && tokens.length > 0) {
      const hay = JSON.stringify(evt.payload).toLowerCase();
      if (tokens.some((t) => hay.includes(t))) {
        hits.push({ actor: evt.actor, topic: evt.topic, payload: evt.payload, seq: evt.seq });
      }
    }
  }
  return hits;
}
