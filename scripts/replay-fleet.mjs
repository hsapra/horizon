// Offline diagnostic. Re-evaluate policy on recorded observations without invoking
// models, viewing customer content, or writing to the source. Each adjacent timer
// pair is isolated. Historical queue state and webhook arrivals are unknown.
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeRunOutcomeScore,
  extractRunScoreSignalsFromEvents,
  toolResultFailed,
} from "@horizon/core";
import { createRuntimeStore } from "@horizon/runtime";
import { checkpointDispatch, planDispatch } from "../apps/server/dist/crew-dispatch.js";
import { parseRunnerStep } from "../apps/server/dist/runner-helpers.js";

const source = process.argv[2];
assert.ok(source, "Provide a read-only Horizon sessions directory.");
const dir = mkdtempSync(join(tmpdir(), "horizon-offline-"));
const stats = {
  sessions: 0,
  malformed: 0,
  excluded: 0,
  previouslyPassedWithoutCalls: 0,
  toolFailures: 0,
  historicVerified: 0,
  stillSupported: 0,
  unverifiedMemoryRequests: 0,
  adjacentTimers: 0,
  beforeDeadline: 0,
  skippedEarly: 0,
  explicitWakeups: 0,
};
const scheduled = (s) =>
  s?.events.find((e) => e.kind === "inbound_trigger")?.triggerKind === "schedule";
try {
  for (const file of readdirSync(source, { withFileTypes: true })) {
    if (!file.isFile() || !file.name.endsWith(".jsonl")) continue;
    let prior;
    for (const line of readFileSync(join(source, file.name), "utf8").split("\n")) {
      if (!line.trim()) continue;
      let s;
      try {
        s = JSON.parse(line);
      } catch {
        stats.malformed++;
        prior = undefined;
        continue;
      }
      if (
        s.mode !== "live" ||
        s.scope !== "service" ||
        s.fork ||
        !Array.isArray(s.events) ||
        s.events.some((e) => e.scope === "personal")
      ) {
        stats.excluded++;
        prior = undefined;
        continue;
      }
      stats.sessions++;
      const calls = s.events.filter((e) => e.kind === "tool_call");
      stats.toolFailures += calls.filter((e) => toolResultFailed(e.result)).length;
      if (!calls.length && s.outcome?.passed) stats.previouslyPassedWithoutCalls++;
      const text = s.events.findLast((e) => e.kind === "llm_turn")?.responsePreview;
      const final = text && parseRunnerStep(text);
      const valid = final?.type === "final" && !final.parseFailed;
      if (s.outcome?.scoreLabel === "verified-delivery") {
        stats.historicVerified++;
        const signals = extractRunScoreSignalsFromEvents({
          events: s.events,
          validFinal: valid,
          status: final?.status ?? "blocked",
          groundedKpiReadings: 0,
        });
        if (computeRunOutcomeScore(signals).label === "verified-delivery") stats.stillSupported++;
      }
      if (!calls.length && valid) {
        try {
          if (JSON.parse(text).memoryUpdate) stats.unverifiedMemoryRequests++;
        } catch {
          /* Incomplete previews are not proof of a write. */
        }
      }
      if (
        prior &&
        scheduled(s) &&
        prior.version === s.configVersion &&
        prior.crew.id === s.crewId &&
        s.startedAtMs > prior.time
      ) {
        stats.adjacentTimers++;
        if (s.startedAtMs + 1500 < prior.deadline) {
          stats.beforeDeadline++;
          const plan = (trigger) =>
            planDispatch(prior.store, prior.crew, [], [], s.startedAtMs, trigger, "timer");
          if (!plan().ready) stats.skippedEarly++;
          if (
            plan({
              topic: "crew.run.triggered",
              triggerKind: "event",
              actor: "operator",
              payload: {},
            }).ready
          )
            stats.explicitWakeups++;
        }
      }
      prior = undefined;
      if (!scheduled(s) || calls.length || !valid) continue;
      const store = createRuntimeStore();
      const crew = { id: s.crewId };
      const time = Math.max(s.startedAtMs, ...s.events.map((e) => e.atMs ?? 0));
      const plan = planDispatch(store, crew, [], [], time);
      checkpointDispatch(
        store,
        crew,
        dir,
        plan,
        {
          session: { ...s, outcome: { passed: false } },
          status: final.status,
          nextCheckSeconds: final.nextCheckSeconds,
          createdInboxItems: [],
        },
        time,
      );
      prior = {
        crew,
        store,
        time,
        version: s.configVersion,
        deadline: time + final.nextCheckSeconds * 1000,
      };
    }
  }
  process.stdout.write(`${JSON.stringify(stats, null, 2)}\n`);
  assert.ok(stats.sessions, "No live service sessions");
  assert.equal(stats.skippedEarly, stats.beforeDeadline);
  assert.equal(stats.explicitWakeups, stats.beforeDeadline);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
