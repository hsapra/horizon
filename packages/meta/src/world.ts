import type {
  Clock,
  FieldProvenanceEntry,
  FleetTriggerKind,
  MockAnswer,
  MockResolutionTier,
  ReplayForkMetadata,
  SessionRecord,
  ToolCallRequest,
  ToolEffect,
  ToolScope,
  ToolTransport,
  TraceEvent,
  WorldSchedulerDecision,
} from "@horizon/core";
import {
  buildFieldProvenance,
  indexRecordedHistory,
  searchHistoryEvidence,
  stableToolKey,
} from "./overlay.js";

export { buildFieldProvenance };

export interface ScheduledWorldEvent {
  readonly atMs: number;
  readonly topic: string;
  readonly actor: string;
  readonly payload: Record<string, unknown>;
  readonly triggerKind?: FleetTriggerKind;
}

export interface VirtualWrite {
  readonly timestampMs: number;
  readonly tool: string;
  readonly args: Record<string, unknown>;
}

export interface WorldSnapshot {
  readonly nowMs: number;
  readonly state: Record<string, unknown>;
  readonly virtualWrites: readonly VirtualWrite[];
  readonly events: readonly ScheduledWorldEvent[];
  readonly session: SessionRecord;
  readonly inferredFieldRatio: number;
}

export interface PersonaSpec {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly traits: string;
}

/** Outbound per-tool mock (tier-4 read inference + emulated write receipts/state patches). */
export interface PerToolMock {
  inferRead?(input: {
    readonly nowMs: number;
    readonly tool: string;
    readonly args: Record<string, unknown>;
    readonly overlay: Readonly<Record<string, unknown>>;
    readonly evidence: readonly Record<string, unknown>[];
  }): Promise<{ readonly value: unknown; readonly confidence?: number }>;
  handleWrite?(input: {
    readonly nowMs: number;
    readonly tool: string;
    readonly args: Record<string, unknown>;
    readonly overlay: Readonly<Record<string, unknown>>;
    readonly personas: readonly PersonaSpec[];
  }): Promise<{
    readonly receipt: Record<string, unknown>;
    readonly statePatch?: Record<string, unknown>;
  }>;
}

/** Separate inbound event scheduler grounded in recorded historical sessions (ADR 0004). */
export interface WorldScheduler {
  scheduleAfterAction(input: {
    readonly nowMs: number;
    readonly lastEvent: TraceEvent;
    readonly overlay: Readonly<Record<string, unknown>>;
    readonly personas: readonly PersonaSpec[];
    readonly historyEvents: readonly TraceEvent[];
  }): Promise<WorldSchedulerDecision>;
  scheduleAmbientEvents?(input: {
    readonly nowMs: number;
    readonly horizonDays: number;
    readonly overlay: Readonly<Record<string, unknown>>;
    readonly personas: readonly PersonaSpec[];
    readonly recordedSessions: readonly SessionRecord[];
    readonly cycleIndex?: number;
  }): Promise<WorldSchedulerDecision>;
}

/** Backward-compatible combined adapter (prefer `toolMock` + `worldScheduler`). */
export interface WorldModelAgent {
  onCounterfactualWrite(input: {
    readonly nowMs: number;
    readonly tool: string;
    readonly args: Record<string, unknown>;
    readonly state: Readonly<Record<string, unknown>>;
    readonly personas: readonly PersonaSpec[];
  }): Promise<{
    readonly receipt: Record<string, unknown>;
    readonly statePatch?: Record<string, unknown>;
    readonly scheduledEvents?: readonly ScheduledWorldEvent[];
  }>;
}

export interface CounterfactualWorldOptions {
  readonly startMs: number;
  readonly crewId?: string;
  readonly configVersion?: string;
  readonly initialState: Record<string, unknown>;
  readonly cassettes?: Record<string, unknown>;
  readonly recordedSessions?: readonly SessionRecord[];
  /** Hard privacy floor (ADR 0004): personal recordings excluded unless explicitly permitted. */
  readonly allowPersonalRecordings?: boolean;
  readonly personas?: readonly PersonaSpec[];
  readonly fork?: ReplayForkMetadata;
  /** Optional per-trial frozen inference cache shared across paired control & candidate arms. */
  readonly sharedReadCache?: Map<string, { readonly value: unknown; readonly confidence?: number }>;
  readonly toolMock?: PerToolMock;
  readonly worldScheduler?: WorldScheduler;
  readonly worldAgent?: WorldModelAgent;
}

export interface CounterfactualWorld {
  readonly clock: Clock;
  nowMs(): number;
  setState(key: string, value: unknown): void;
  getState(key: string): unknown;
  scheduleEvent(event: ScheduledWorldEvent): void;
  advanceThinking(ms: number): void;
  advanceTime(deltaMs: number): readonly ScheduledWorldEvent[];
  peekNextEventAtMs(): number | null;
  jumpToNextEvent(): readonly ScheduledWorldEvent[];
  callTool(input: {
    readonly tool: string;
    readonly effect: ToolEffect;
    readonly scope?: ToolScope;
    readonly args: Record<string, unknown>;
  }): Promise<Record<string, unknown> & { readonly mockAnswer: MockAnswer }>;
  asToolTransport(): ToolTransport;
  snapshot(): WorldSnapshot;
}

/**
 * Universal 3-layer lazily built counterfactual world (ADR 0004):
 * - 4-tier per-tool mock lookup (exact recorded -> run overlay -> evidence search -> inference)
 *   with overlay write-back and per-field provenance (`recorded` | `overlay` | `inferred`).
 * - Separate inbound `WorldScheduler` decoupled from tool mocking.
 * - Single simulated clock advancing only on explicit `advanceThinking` / `advanceTime` / `jumpToNextEvent`.
 * - Enforces personal-scope recording isolation by default.
 */
export function createCounterfactualWorld(
  options: CounterfactualWorldOptions,
): CounterfactualWorld {
  let clockMs = options.startMs;
  const allowPersonal = options.allowPersonalRecordings ?? false;
  const overlay: Record<string, unknown> = structuredClone(options.initialState);
  const mutatedOverlayKeys = new Set<string>();
  const readCache = new Map<string, MockAnswer>();
  const readCacheRevision = new Map<string, number>();
  const cassettes = options.cassettes ?? {};
  const personas = options.personas ?? [];
  const virtualWrites: VirtualWrite[] = [];
  const firedEvents: ScheduledWorldEvent[] = [];
  const firedWorldEvents: ScheduledWorldEvent[] = [];
  const pendingEvents: ScheduledWorldEvent[] = [];
  const traceEvents: TraceEvent[] = [];
  let worldRevision = 0;

  const { allowedHistory, exactReadIndex: exactIndex } = indexRecordedHistory(
    options.recordedSessions ?? [],
    allowPersonal,
    options.fork,
  );

  let totalFields = 0;
  let inferredFields = 0;
  let seqCounter = 0;
  const nextSeq = () => {
    seqCounter += 1;
    return seqCounter;
  };

  function recordClockJump(toMs: number, reason: "thinking" | "idle_jump"): void {
    const fromMs = clockMs;
    clockMs = toMs;
    traceEvents.push({
      seq: nextSeq(),
      atMs: clockMs,
      kind: "clock_advance",
      fromMs,
      toMs,
      reason,
    });
  }

  function applyStatePatch(patch?: Record<string, unknown>): void {
    if (!patch) {
      return;
    }
    for (const [k, v] of Object.entries(patch)) {
      overlay[k] = structuredClone(v);
      mutatedOverlayKeys.add(k);
    }
  }

  function drainDueEvents(): readonly ScheduledWorldEvent[] {
    const due: ScheduledWorldEvent[] = [];
    for (let i = 0; i < pendingEvents.length; ) {
      const evt = pendingEvents[i];
      if (evt && evt.atMs <= clockMs) {
        due.push(evt);
        pendingEvents.splice(i, 1);
      } else {
        i += 1;
      }
    }
    due.sort((a, b) => a.atMs - b.atMs);
    for (const evt of due) {
      firedEvents.push(evt);
      const isSyntheticScheduleTick =
        evt.triggerKind === "schedule" && evt.topic === "program.schedule.tick";
      if (!isSyntheticScheduleTick) {
        firedWorldEvents.push(evt);
        if (firedWorldEvents.length > 20) {
          firedWorldEvents.shift();
        }
        worldRevision += 1;
      }
      traceEvents.push({
        seq: nextSeq(),
        atMs: evt.atMs,
        kind: "inbound_trigger",
        triggerKind: evt.triggerKind ?? "event",
        actor: evt.actor,
        topic: evt.topic,
        payload: structuredClone(evt.payload),
        scope: "service",
        provenance: "inferred",
      });
    }
    return due;
  }

  function finishRead(params: {
    readonly tool: string;
    readonly scope: ToolScope;
    readonly args: Record<string, unknown>;
    readonly source: string;
    readonly tier: MockResolutionTier;
    readonly value: unknown;
    readonly provenance: readonly FieldProvenanceEntry[];
    readonly cacheKey?: string;
    readonly entityKey?: string;
    readonly writeBack?: boolean;
  }): Record<string, unknown> & { readonly mockAnswer: MockAnswer } {
    const data = structuredClone(params.value);
    const mockAnswer: MockAnswer = {
      value: data,
      resolutionTier: params.tier,
      provenance: params.provenance,
      writeBackToOverlay: Boolean(params.writeBack),
    };
    if (params.cacheKey) {
      readCache.set(params.cacheKey, mockAnswer);
      readCacheRevision.set(params.cacheKey, worldRevision);
    }
    if (params.writeBack && params.entityKey) {
      overlay[params.entityKey] = structuredClone(data);
    }
    for (const entry of params.provenance) {
      totalFields += 1;
      if (entry.kind === "inferred") {
        inferredFields += 1;
      }
    }
    traceEvents.push({
      seq: nextSeq(),
      atMs: clockMs,
      kind: "tool_call",
      tool: params.tool,
      effect: "read",
      scope: params.scope,
      args: structuredClone(params.args),
      result: data,
      provenance: params.provenance,
      resolutionTier: params.tier,
    });
    return { ok: true, source: params.source, data, mockAnswer };
  }

  async function resolveRead(
    tool: string,
    scope: ToolScope,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown> & { readonly mockAnswer: MockAnswer }> {
    const key = stableToolKey(tool, args);
    const entityKey = typeof args.entityKey === "string" ? args.entityKey : undefined;

    // Counterfactual writes inside this run must remain visible to subsequent reads.
    if (entityKey && mutatedOverlayKeys.has(entityKey)) {
      const val = overlay[entityKey];
      return finishRead({
        tool,
        scope,
        args,
        source: "world_overlay",
        tier: "overlay",
        value: val,
        provenance: buildFieldProvenance(val, "overlay"),
      });
    }

    const exact = exactIndex.get(key);
    const rawKey = `${tool}:${JSON.stringify(args)}`;
    const exactCassetteHit = Object.prototype.hasOwnProperty.call(cassettes, rawKey)
      ? cassettes[rawKey]
      : Object.prototype.hasOwnProperty.call(cassettes, key)
        ? cassettes[key]
        : undefined;
    const cached = readCache.get(key);

    // Stateful Day 2+ reads: once counterfactual writes or exogenous world events have evolved
    // the world AND a live `toolMock.inferRead` is available, synthesize an updated response
    // grounded in the Day-1 baseline recording + overlay + subsequent writes/events instead of
    // returning stale Day-1 cassettes.
    const worldStateEvolved = virtualWrites.length > 0 || firedWorldEvents.length > 0;
    if (worldStateEvolved && options.toolMock?.inferRead) {
      if (cached && readCacheRevision.get(key) === worldRevision) {
        return finishRead({
          tool,
          scope,
          args,
          source: "world_overlay",
          tier: "overlay",
          value: cached.value,
          provenance: cached.provenance,
        });
      }
      const baselineValue =
        exact !== undefined
          ? exact.result
          : exactCassetteHit !== undefined
            ? exactCassetteHit
            : cached?.value;
      const statefulEvidence: Record<string, unknown>[] = [];
      if (baselineValue !== undefined) {
        statefulEvidence.push({
          kind: "recorded_baseline",
          tool,
          args: structuredClone(args),
          value: structuredClone(baselineValue),
          ...(exact ? { sourceEventSeq: exact.seq } : {}),
        });
      }
      statefulEvidence.push({
        kind: "world_evolution",
        virtualWrites: structuredClone(virtualWrites.slice(-10)),
        firedWorldEvents: structuredClone(firedWorldEvents.slice(-10)),
      });
      statefulEvidence.push(...searchHistoryEvidence(allowedHistory, tool, args).slice(0, 5));

      const sharedKey = `stateful:${worldRevision}:${key}`;
      const sharedHit = options.sharedReadCache?.get(sharedKey);
      const inferred =
        sharedHit !== undefined
          ? structuredClone(sharedHit)
          : await options.toolMock.inferRead({
              nowMs: clockMs,
              tool,
              args,
              overlay,
              evidence: statefulEvidence,
            });
      if (sharedHit === undefined && options.sharedReadCache) {
        options.sharedReadCache.set(sharedKey, structuredClone(inferred));
      }
      return finishRead({
        tool,
        scope,
        args,
        source: "stateful_inferred",
        tier: "inferred",
        value: inferred.value,
        provenance: buildFieldProvenance(inferred.value, "inferred", {
          confidence: inferred.confidence ?? 0.75,
        }),
        cacheKey: key,
        ...(entityKey ? { entityKey } : {}),
        writeBack: true,
      });
    }

    // Tier 1: Exact recorded match (history sessions or cassette)
    if (exact) {
      return finishRead({
        tool,
        scope,
        args,
        source: "cassette",
        tier: "exact_recorded",
        value: exact.result,
        provenance: buildFieldProvenance(exact.result, "recorded", { sourceEventSeq: exact.seq }),
        cacheKey: key,
        writeBack: true,
      });
    }
    if (exactCassetteHit !== undefined) {
      return finishRead({
        tool,
        scope,
        args,
        source: "cassette",
        tier: "exact_recorded",
        value: exactCassetteHit,
        provenance: buildFieldProvenance(exactCassetteHit, "recorded"),
        cacheKey: key,
        writeBack: true,
      });
    }

    // Tier 2: Run overlay (prior read write-backs or seeded initialState entity)
    if (cached) {
      return finishRead({
        tool,
        scope,
        args,
        source: "world_overlay",
        tier: "overlay",
        value: cached.value,
        provenance: cached.provenance,
      });
    }
    if (entityKey && Object.prototype.hasOwnProperty.call(overlay, entityKey)) {
      const val = overlay[entityKey];
      return finishRead({
        tool,
        scope,
        args,
        source: "world_overlay",
        tier: "overlay",
        value: val,
        provenance: buildFieldProvenance(val, "overlay"),
        cacheKey: key,
      });
    }

    // Tier 3: Evidence search over service-scope recorded history (written back to overlay)
    const evidence = searchHistoryEvidence(allowedHistory, tool, args);
    if (evidence.length > 0) {
      const top = evidence[0] as Record<string, unknown>;
      const val = top.result ?? top.payload ?? top;
      const seq = typeof top.seq === "number" ? top.seq : undefined;
      return finishRead({
        tool,
        scope,
        args,
        source: "evidence_search",
        tier: "evidence_search",
        value: val,
        provenance: buildFieldProvenance(
          val,
          "recorded",
          seq !== undefined ? { sourceEventSeq: seq } : undefined,
        ),
        cacheKey: key,
        ...(entityKey ? { entityKey } : {}),
        writeBack: true,
      });
    }

    // Tier 4: Inference fallback (frozen in sharedReadCache across paired arms + written back to overlay)
    if (options.toolMock?.inferRead) {
      const sharedKey = `infer:${worldRevision}:${key}`;
      const sharedHit = options.sharedReadCache?.get(sharedKey);
      const inferred =
        sharedHit !== undefined
          ? structuredClone(sharedHit)
          : await options.toolMock.inferRead({
              nowMs: clockMs,
              tool,
              args,
              overlay,
              evidence,
            });
      if (sharedHit === undefined && options.sharedReadCache) {
        options.sharedReadCache.set(sharedKey, structuredClone(inferred));
      }
      return finishRead({
        tool,
        scope,
        args,
        source: "inferred",
        tier: "inferred",
        value: inferred.value,
        provenance: buildFieldProvenance(inferred.value, "inferred", {
          confidence: inferred.confidence ?? 0.6,
        }),
        cacheKey: key,
        ...(entityKey ? { entityKey } : {}),
        writeBack: true,
      });
    }

    // Optional tool-name-only cassette fallback (args did NOT match any exact recording):
    // NEVER classify as exact_recorded or recorded provenance.
    if (Object.prototype.hasOwnProperty.call(cassettes, tool)) {
      const toolFallback = cassettes[tool];
      return finishRead({
        tool,
        scope,
        args,
        source: "cassette_tool_fallback",
        tier: "inferred",
        value: toolFallback,
        provenance: buildFieldProvenance(toolFallback, "inferred", { confidence: 0.5 }),
        cacheKey: key,
        writeBack: true,
      });
    }

    return finishRead({
      tool,
      scope,
      args,
      source: "empty",
      tier: "inferred",
      value: null,
      provenance: buildFieldProvenance(null, "inferred", { confidence: 0 }),
      cacheKey: key,
      writeBack: true,
    });
  }

  async function invokeTool(input: {
    readonly tool: string;
    readonly effect: ToolEffect;
    readonly scope?: ToolScope;
    readonly args: Record<string, unknown>;
  }): Promise<Record<string, unknown> & { readonly mockAnswer: MockAnswer }> {
    const scope: ToolScope = input.scope ?? "service";
    if (input.effect === "read") {
      return resolveRead(input.tool, scope, input.args);
    }

    virtualWrites.push({
      timestampMs: clockMs,
      tool: input.tool,
      args: structuredClone(input.args),
    });
    worldRevision += 1;
    let receipt: Record<string, unknown> = {
      ok: true,
      dryRun: true,
      writeIndex: virtualWrites.length,
    };
    let resolutionTier: MockResolutionTier = "overlay";

    if (options.toolMock?.handleWrite) {
      const res = await options.toolMock.handleWrite({
        nowMs: clockMs,
        tool: input.tool,
        args: input.args,
        overlay,
        personas,
      });
      receipt = { ok: true, dryRun: true, ...res.receipt };
      resolutionTier = "inferred";
      applyStatePatch(res.statePatch);
    } else if (options.worldAgent) {
      const reaction = await options.worldAgent.onCounterfactualWrite({
        nowMs: clockMs,
        tool: input.tool,
        args: input.args,
        state: overlay,
        personas,
      });
      receipt = { ok: true, dryRun: true, ...reaction.receipt };
      resolutionTier = "inferred";
      applyStatePatch(reaction.statePatch);
      for (const evt of reaction.scheduledEvents ?? []) {
        pendingEvents.push(evt);
      }
    }

    const writeProv = buildFieldProvenance(receipt, "overlay");
    const mockAnswer: MockAnswer = {
      value: receipt,
      resolutionTier,
      provenance: writeProv,
      writeBackToOverlay: true,
    };
    const writeEvent: TraceEvent = {
      seq: nextSeq(),
      atMs: clockMs,
      kind: "tool_call",
      tool: input.tool,
      effect: "write",
      scope,
      args: structuredClone(input.args),
      result: receipt,
      provenance: writeProv,
      resolutionTier,
    };
    traceEvents.push(writeEvent);

    if (options.worldScheduler) {
      const decision = await options.worldScheduler.scheduleAfterAction({
        nowMs: clockMs,
        lastEvent: writeEvent,
        overlay,
        personas,
        historyEvents: allowedHistory,
      });
      for (const evt of decision.scheduled) {
        pendingEvents.push({
          atMs: evt.dueAtMs,
          triggerKind: evt.triggerKind,
          topic: evt.topic,
          actor: evt.actor,
          payload: evt.payload,
        });
      }
    }

    return { ...receipt, mockAnswer };
  }

  const clock: Clock = { mode: "simulated", nowMs: () => clockMs };

  return {
    clock,
    nowMs: () => clockMs,
    setState(key, value) {
      overlay[key] = structuredClone(value);
      mutatedOverlayKeys.add(key);
    },
    getState: (key) => overlay[key],
    scheduleEvent(event) {
      pendingEvents.push(event);
    },
    advanceThinking(ms) {
      if (ms < 0) {
        throw new Error("Thinking advance must be non-negative");
      }
      recordClockJump(clockMs + ms, "thinking");
    },
    advanceTime(deltaMs) {
      if (deltaMs < 0) {
        throw new Error("Virtual clock deltaMs must be non-negative");
      }
      recordClockJump(clockMs + deltaMs, "idle_jump");
      return drainDueEvents();
    },
    peekNextEventAtMs() {
      if (pendingEvents.length === 0) {
        return null;
      }
      return Math.min(...pendingEvents.map((e) => e.atMs));
    },
    jumpToNextEvent() {
      if (pendingEvents.length === 0) {
        return [];
      }
      const nextDue = Math.min(...pendingEvents.map((e) => e.atMs));
      if (nextDue > clockMs) {
        recordClockJump(nextDue, "idle_jump");
      }
      return drainDueEvents();
    },
    callTool: invokeTool,
    asToolTransport(): ToolTransport {
      return {
        mode: "replay",
        async invoke(req: ToolCallRequest): Promise<MockAnswer> {
          return (await invokeTool(req)).mockAnswer;
        },
      };
    },
    snapshot(): WorldSnapshot {
      const sessionId = options.fork
        ? `replay_${options.fork.proposalId}_${options.fork.caseId}_${options.fork.arm}_${options.fork.runIndex}`
        : `sim_${options.startMs}`;
      return {
        nowMs: clockMs,
        state: structuredClone(overlay),
        virtualWrites: structuredClone(virtualWrites),
        events: structuredClone(firedEvents),
        inferredFieldRatio: totalFields > 0 ? inferredFields / totalFields : 0,
        session: {
          sessionId,
          crewId: options.crewId ?? "crew/sim",
          configVersion: options.fork?.configVersion ?? options.configVersion ?? "v0.0.0",
          startedAtMs: options.startMs,
          mode: "replay",
          scope: allowPersonal ? "personal" : "service",
          ...(options.fork ? { fork: options.fork } : {}),
          events: structuredClone(traceEvents),
        },
      };
    },
  };
}
