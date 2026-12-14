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
        "You are Horizon's Per-Tool Inference Mock. Fill missing read tool data consistently with the observable overlay and recorded evidence.",
        `Company context: ${options.companyContext}`,
        `Simulated time (ms): ${nowMs}`,
        `Read tool "${tool}" args: ${JSON.stringify(args)}`,
        `Current overlay JSON: ${JSON.stringify(overlay)}`,
        `Related recorded evidence: ${JSON.stringify(evidence.slice(0, 5))}`,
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

/**
 * Separate LLM-backed World-Scheduler (ADR 0004).
 * Decides what inbound events (human replies, webhooks, peer systems) occur next and when,
 * grounded in historical recordings — completely decoupled from outbound tool mocking.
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
        'Return ONLY valid JSON: {"scheduled":[{"delayHours":24,"triggerKind":"event"|"webhook"|"slack","actor":"...","topic":"...","payload":{}}],"rationale":"1 sentence"}',
      ].join("\n\n");

      const parsed = parseJson(await options.callLlm(prompt));
      const rawList = Array.isArray(parsed.scheduled) ? parsed.scheduled : [];
      const scheduled: WorldEvent[] = rawList
        .map((item, idx) => {
          const rec = asRecord(item);
          if (typeof rec.topic !== "string" || typeof rec.actor !== "string") {
            return null;
          }
          const delayHours = Math.max(1, Number(rec.delayHours ?? 24));
          const triggerKind =
            rec.triggerKind === "webhook" ||
            rec.triggerKind === "slack" ||
            rec.triggerKind === "schedule"
              ? rec.triggerKind
              : "event";
          return {
            id: `wevt_${nowMs}_${idx}`,
            dueAtMs: nowMs + delayHours * HOUR_MS,
            triggerKind,
            actor: rec.actor,
            topic: rec.topic,
            payload: asRecord(rec.payload),
          } satisfies WorldEvent;
        })
        .filter((e): e is WorldEvent => e !== null);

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
