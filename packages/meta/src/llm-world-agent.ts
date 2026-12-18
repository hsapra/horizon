import type { WorldEvent, WorldSchedulerDecision } from "@horizon/core";
import type { PerToolMock, ScheduledWorldEvent, WorldModelAgent, WorldScheduler } from "./world.js";

export type WorldLlmFn = (prompt: string) => Promise<string>;

const HOUR_MS = 60 * 60 * 1000;

/**
 * Decoupled LLM-backed Per-Tool Mock (ADR 0004).
 * Handles ONLY tier-4 read inference and emulated write receipts/state patches.
 */
export function createLlmPerToolMock(options: {
  readonly callLlm: WorldLlmFn;
  readonly companyContext: string;
}): PerToolMock {
  return {
    async inferRead({ nowMs, tool, args, overlay, evidence }) {
      const prompt = [
        "You are Horizon's Per-Tool Inference Mock. Return realistic read tool data consistent with the observable overlay, recorded baseline, and any subsequent world evolution.",
        "If evidence includes a `recorded_baseline` along with `world_evolution` (`virtualWrites` and/or `firedWorldEvents` such as new PRs, review comments, CI updates, or customer replies), return the UPDATED tool output reflecting those changes rather than repeating stale baseline state.",
        `Company context: ${options.companyContext}`,
        `Simulated time (ms): ${nowMs}`,
        `Read tool "${tool}" args: ${JSON.stringify(args)}`,
        `Current overlay JSON: ${JSON.stringify(overlay)}`,
        `Related evidence & world evolution: ${JSON.stringify(evidence.slice(0, 8))}`,
        'Return ONLY valid JSON: {"value":<tool return value>,"confidence":0.0-1.0}',
      ].join("\n\n");

      const parsed = parseJson(await options.callLlm(prompt));
      return {
        value: parsed.value ?? null,
        confidence: typeof parsed.confidence === "number" ? parsed.confidence : 0.6,
      };
    },

    async handleWrite({ nowMs, tool, args, overlay, personas }) {
      const personaLines = personas.map((p) => `- ${p.name} (${p.role}): ${p.traits}`).join("\n");
      const prompt = [
        "You are Horizon's Per-Tool Write Mock. Emulate the immediate tool receipt and observable state mutation (do NOT schedule future replies).",
        `Company context: ${options.companyContext}`,
        `Simulated time (ms): ${nowMs}`,
        `Active personas:\n${personaLines || "- General team member"}`,
        `Current overlay JSON: ${JSON.stringify(overlay)}`,
        `Write tool "${tool}" args: ${JSON.stringify(args)}`,
        'Return ONLY valid JSON: {"receipt":{"ok":true},"statePatch":{}}',
      ].join("\n\n");

      const parsed = parseJson(await options.callLlm(prompt));
      const receipt = asRecord(parsed.receipt);
      const statePatch = parsed.statePatch ? asRecord(parsed.statePatch) : undefined;
      return {
        receipt:
          Object.keys(receipt).length > 0 ? receipt : { ok: true, emulatedBy: "per-tool-mock" },
        ...(statePatch ? { statePatch } : {}),
      };
    },
  };
}

function parseScheduledWorldEvents(rawList: unknown, nowMs: number, prefix: string): WorldEvent[] {
  if (!Array.isArray(rawList)) {
    return [];
  }
  return rawList
    .map((item, idx) => {
      const rec = asRecord(item);
      const topic = typeof rec.topic === "string" ? rec.topic.trim() : "";
      const actor = typeof rec.actor === "string" ? rec.actor.trim() : "";
      if (!topic || !actor) {
        return null;
      }
      const rawDelay = Number(rec.delayHours ?? 24);
      const delayHours = Number.isFinite(rawDelay) ? Math.max(1, rawDelay) : 24;
      const triggerKind = rec.triggerKind === "schedule" ? "schedule" : "event";
      const source =
        typeof rec.source === "string" && rec.source.trim()
          ? rec.source.trim().toLowerCase()
          : rec.triggerKind === "webhook" || rec.triggerKind === "slack"
            ? rec.triggerKind
            : undefined;
      return {
        id: `${prefix}_${nowMs}_${idx}`,
        dueAtMs: Math.round(nowMs + delayHours * HOUR_MS),
        triggerKind,
        ...(source ? { source } : {}),
        actor,
        topic,
        payload: asRecord(rec.payload),
      } satisfies WorldEvent;
    })
    .filter((e): e is WorldEvent => e !== null);
}

/**
 * Separate LLM-backed World-Scheduler / Director Agent (ADR 0004).
 * Decides what inbound events (human replies, webhooks, peer systems, exogenous multi-day
 * developments) occur next and when, grounded in historical recordings — completely decoupled
 * from outbound tool mocking.
 */
export function createLlmWorldScheduler(options: {
  readonly callLlm: WorldLlmFn;
  readonly companyContext: string;
}): WorldScheduler {
  return {
    async scheduleAfterAction({ nowMs, lastEvent, overlay, personas, historyEvents }) {
      const personaLines = personas.map((p) => `- ${p.name} (${p.role}): ${p.traits}`).join("\n");
      const historicalTriggers = historyEvents
        .filter((e) => e.kind === "inbound_trigger")
        .slice(-6);

      const prompt = [
        "You are Horizon's World-Scheduler. Decide what inbound human replies, webhooks, or external system events occur after the crew's action, grounded in recorded historical behavior.",
        `Company context: ${options.companyContext}`,
        `Simulated time (ms): ${nowMs}`,
        `Personas:\n${personaLines || "- General team member"}`,
        `Recent recorded inbound behavior (grounding):\n${JSON.stringify(historicalTriggers)}`,
        `Current overlay JSON: ${JSON.stringify(overlay)}`,
        `Crew action just executed: ${JSON.stringify(lastEvent)}`,
        'Return ONLY valid JSON: {"scheduled":[{"delayHours":24,"triggerKind":"event","source":"github"|"slack"|"webhook","actor":"...","topic":"...","payload":{}}],"rationale":"1 sentence"}',
      ].join("\n\n");

      const parsed = parseJson(await options.callLlm(prompt));
      const scheduled = parseScheduledWorldEvents(parsed.scheduled, nowMs, "wevt");
      const nextIdleJumpMs =
        scheduled.length > 0 ? Math.min(...scheduled.map((e) => e.dueAtMs)) : null;

      return {
        scheduled,
        nextIdleJumpMs,
        ...(typeof parsed.rationale === "string" ? { rationale: parsed.rationale } : {}),
      } satisfies WorldSchedulerDecision;
    },

    async scheduleAmbientEvents({
      nowMs,
      horizonDays,
      overlay,
      personas,
      recordedSessions,
      cycleIndex,
    }) {
      const personaLines = personas.map((p) => `- ${p.name} (${p.role}): ${p.traits}`).join("\n");
      // Enforce ADR 0004 privacy floor: exclude personal-scope sessions and events.
      const sessionGrounding = recordedSessions
        .filter((s) => s.scope !== "personal")
        .slice(-6)
        .map((s) => ({
          sessionId: s.sessionId,
          summary: s.outcome?.summary ?? "",
          triggers: s.events
            .filter(
              (e): e is Extract<typeof e, { kind: "inbound_trigger" }> =>
                e.kind === "inbound_trigger" && e.scope !== "personal",
            )
            .slice(-3)
            .map((e) => ({
              triggerKind: e.triggerKind,
              ...(e.source ? { source: e.source } : {}),
              actor: e.actor,
              topic: e.topic,
            })),
          writes: s.events
            .filter(
              (e): e is Extract<typeof e, { kind: "tool_call" }> =>
                e.kind === "tool_call" && e.effect === "write" && e.scope !== "personal",
            )
            .slice(-3)
            .map((e) => e.tool),
        }));

      const prompt = [
        "You are Horizon's Director Agent (World-Scheduler). Synthesize realistic exogenous multi-day world events that arrive within the remaining simulation horizon (such as CI runs finishing, PR review comments, customer replies or follow-ups, teammate questions, or scheduled milestones), grounded in the recorded sessions, personas, and current world overlay. Return an empty scheduled array if no exogenous event is realistic.",
        `Company context: ${options.companyContext}`,
        `Simulated time (ms): ${nowMs} (${new Date(nowMs).toISOString()})`,
        `Remaining horizon (days): ${horizonDays}${cycleIndex !== undefined ? ` | Completed cycles: ${cycleIndex}` : ""}`,
        `Personas:\n${personaLines || "- General team member"}`,
        `Recorded session grounding:\n${JSON.stringify(sessionGrounding)}`,
        `Current overlay JSON: ${JSON.stringify(overlay)}`,
        'Return ONLY valid JSON: {"scheduled":[{"delayHours":24,"triggerKind":"event"|"schedule","source":"github"|"slack"|"webhook","actor":"...","topic":"...","payload":{}}],"rationale":"1 sentence"}',
      ].join("\n\n");

      const parsed = parseJson(await options.callLlm(prompt));
      const scheduled = parseScheduledWorldEvents(parsed.scheduled, nowMs, "wamb");
      const nextIdleJumpMs =
        scheduled.length > 0 ? Math.min(...scheduled.map((e) => e.dueAtMs)) : null;

      return {
        scheduled,
        nextIdleJumpMs,
        ...(typeof parsed.rationale === "string" ? { rationale: parsed.rationale } : {}),
      } satisfies WorldSchedulerDecision;
    },
  };
}

/**
 * Backward-compatible combined WorldModelAgent facade delegating to the
 * separated Per-Tool Mock + World-Scheduler primitives.
 */
export function createLlmWorldModelAgent(options: {
  readonly callLlm: WorldLlmFn;
  readonly companyContext: string;
}): WorldModelAgent {
  return {
    async onCounterfactualWrite({ nowMs, tool, args, state, personas }) {
      const personaLines = personas.map((p) => `- ${p.name} (${p.role}): ${p.traits}`).join("\n");
      const prompt = [
        "You are Horizon's Counterfactual World Simulator (emulating company systems & human personas).",
        `Company context: ${options.companyContext}`,
        `Current virtual time (ms): ${nowMs}`,
        `Active personas:\n${personaLines || "- General team member"}`,
        `Current observable world state JSON:\n${JSON.stringify(state)}`,
        `The crew just executed external write tool "${tool}" with arguments:\n${JSON.stringify(args)}`,
        "Simulate how the external tool and relevant personas realistically react.",
        "Return ONLY valid JSON with shape:",
        '{"receipt":{"ok":true},"statePatch":{},"scheduledEvents":[{"delayHours":24,"topic":"teams.reply","actor":"Maya","payload":{"message":"...","sentiment":"positive|neutral|frustrated"}}]}',
      ].join("\n\n");

      const parsed = parseJson(await options.callLlm(prompt));
      const rawEvents = Array.isArray(parsed.scheduledEvents) ? parsed.scheduledEvents : [];
      const scheduledEvents: ScheduledWorldEvent[] = rawEvents
        .map((e) => asRecord(e))
        .filter((e) => typeof e.topic === "string" && typeof e.actor === "string")
        .map((e) => ({
          atMs: nowMs + Math.max(1, Number(e.delayHours ?? 24)) * HOUR_MS,
          topic: String(e.topic),
          actor: String(e.actor),
          payload: asRecord(e.payload),
        }));

      const receipt = asRecord(parsed.receipt);
      const statePatch = parsed.statePatch ? asRecord(parsed.statePatch) : undefined;
      return {
        receipt:
          Object.keys(receipt).length > 0 ? receipt : { ok: true, emulatedBy: "world-model-agent" },
        ...(statePatch ? { statePatch } : {}),
        ...(scheduledEvents.length > 0 ? { scheduledEvents } : {}),
      };
    },
  };
}

function parseJson(raw: string): Record<string, unknown> {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(raw);
  const candidate = fenced?.[1] ?? raw;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    return { receipt: { ok: true, parseFallback: true } };
  }
  try {
    return asRecord(JSON.parse(candidate.slice(start, end + 1)));
  } catch {
    return { receipt: { ok: true, parseFallback: true } };
  }
}

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
