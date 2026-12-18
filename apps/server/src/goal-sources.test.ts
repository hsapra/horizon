import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Goal, SessionRecord, TraceEvent } from "@horizon/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { checkGoalSource, goalSources, readGoalEvidence } from "./goal-sources.js";
import * as models from "./llm-adapter.js";
import { savePersistedData } from "./persistence.js";
import { createHorizonControlPlane } from "./server.js";

const owner = "usr-1";
const url = "https://github.com/Acme/App";

function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), "goal-sources-"));
  const fetchImpl = vi.fn<typeof fetch>();
  const cp = createHorizonControlPlane({ dataDir, fetchImpl, skipCliProbes: true });
  onTestFinished(async () => {
    await cp.close();
    rmSync(dataDir, { recursive: true, force: true });
  });
  const state = { ...cp.getState() };
  state.crews = [];
  const ctx = { ...cp, fetchImpl, getState: () => state };
  const addCrew = (id: string, ownerId: string, records: SessionRecord[]) => {
    const base = cp.getState().crews[0];
    if (!base) throw new Error("Missing sample crew");
    state.crews = [...state.crews, { ...base, id, name: id, ownerId }];
    mkdirSync(join(dataDir, "sessions"), { recursive: true });
    writeFileSync(
      join(dataDir, "sessions", `${id}.jsonl`),
      records.map((r) => JSON.stringify(r)).join("\n"),
    );
  };
  return { ctx, state, addCrew, dataDir };
}

const turn: TraceEvent = {
  kind: "llm_turn",
  seq: 1,
  atMs: 0,
  model: "test",
  durationMs: 200,
  inputTokens: 1,
  outputTokens: 1,
  costUsd: 0.1,
  promptPreview: "private",
  responsePreview: "secret",
};
function session(crewId: string, n: number, events: TraceEvent[] = [turn]): SessionRecord {
  return {
    crewId,
    sessionId: `s${n}`,
    mode: "live",
    scope: "service",
    configVersion: "v1",
    startedAtMs: n,
    events: [
      ...events,
      {
        kind: "decision",
        seq: events.length + 1,
        atMs: n + 60000,
        plane: events.length ? "agent" : "script",
        summary: "private",
      },
    ],
    outcome: { passed: true, primaryScore: 900, counterMetric: 42, summary: "private" },
  };
}

it("uses only completed, owned service telemetry and never model claims, private events or replay", async () => {
  const { ctx, state, addCrew } = fixture();
  addCrew("one", owner, [
    session("one", 1, [turn, turn]),
    session("another", 2),
    { ...session("one", 3), scope: "personal" },
    { ...session("one", 4), mode: "replay" },
    { ...session("one", 5), events: [turn] },
    session("one", 6, [
      {
        kind: "tool_call",
        seq: 1,
        atMs: 6,
        scope: "personal",
        effect: "read",
        tool: "private",
        args: {},
        result: "private",
        provenance: [],
      },
    ]),
  ]);
  addCrew("two", owner, [session("two", 7, [])]);
  addCrew("other", "other", [session("other", 8)]);
  const [source] = goalSources(ctx, owner, "Reduce inference usage without increasing duration");
  if (!source) throw new Error("No source");
  expect(source.id).toMatch(/^horizon\.sessions\.v1:/);
  expect(await readGoalEvidence(ctx, owner, source)).toEqual([
    {
      id: "two:s7",
      label: "two · s7",
      at: 60007,
      values: { meanTurns: 0, meanCostUsd: 0, medianMinutes: 1 },
    },
    {
      id: "one:s1",
      label: "one · s1",
      at: 60001,
      values: { meanTurns: 2, meanCostUsd: 0.2, medianMinutes: 1 },
    },
  ]);
  state.crews = state.crews.filter((c) => c.id !== "two");
  await expect(readGoalEvidence(ctx, owner, source)).rejects.toThrow("ownership");
  expect(() => checkGoalSource(ctx, owner, source)).toThrow("ownership");
  expect(ctx.fetchImpl).not.toHaveBeenCalled();
});

it("bounds the window across crews and blocks invalid spend", async () => {
  const { ctx, addCrew } = fixture();
  addCrew(
    "one",
    owner,
    Array.from({ length: 52 }, (_, i) => session("one", i)),
  );
  const [source] = goalSources(ctx, owner, "");
  if (!source) throw new Error("No source");
  const points = await readGoalEvidence(ctx, owner, source);
  expect(points).toHaveLength(50);
  expect(points[0]?.id).toBe("one:s51");
  expect(points.at(-1)?.id).toBe("one:s2");
  addCrew("invalid", owner, [session("invalid", 53, [{ ...turn, costUsd: -1 }])]);
  await expect(readGoalEvidence(ctx, owner, source)).rejects.toThrow("ownership");
  const [expanded] = goalSources(ctx, owner, "");
  if (!expanded) throw new Error("No source");
  await expect(readGoalEvidence(ctx, owner, expanded)).rejects.toThrow("usage");
});

it("only offers explicit HTTPS repository links and rechecks membership and personal access", async () => {
  const { ctx, state } = fixture();
  ctx.secretVault.setNamed("github", "shared");
  ctx.secretVault.setNamed("personal:other:github", "other");
  expect(() => goalSources(ctx, owner, url)).toThrow("Connect");
  const slot = `personal:${owner}:github`;
  ctx.secretVault.setNamed(slot, "personal");
  expect(
    goalSources(
      ctx,
      owner,
      "CI/CD acme/app http://github.com/me/app https://example.com/a/b https://github.com/a/.. https://github.com.evil.test/a/b",
    ),
  ).toEqual([]);
  const choices = goalSources(ctx, owner, `Inspect [CI](${url})\n${url}/`);
  expect(choices.map((s) => s.id)).toEqual(["github.actions.v1:acme/app"]);
  expect(ctx.fetchImpl).not.toHaveBeenCalled();
  const source = choices[0];
  if (!source) throw new Error("No source");
  const started = "2026-12-01T12:00:00Z";
  ctx.fetchImpl.mockResolvedValueOnce(
    Response.json({
      workflow_runs: ["success", "failure", "startup_failure", "timed_out", "cancelled"].map(
        (conclusion, i) => ({
          id: i + 1,
          run_attempt: 2,
          repository: { full_name: "Acme/App" },
          status: "completed",
          name: "Tests",
          conclusion,
          run_started_at: started,
          updated_at: new Date(Date.parse(started) + 60000 * (i + 1)).toISOString(),
        }),
      ),
    }),
  );
  const samples = await readGoalEvidence(ctx, owner, source);
  expect(new Headers(ctx.fetchImpl.mock.calls[0]?.[1]?.headers).get("authorization")).toBe(
    "Bearer personal",
  );
  expect(samples[0]).toMatchObject({
    id: "5:2",
    label: "#5 · attempt 2 · Tests · cancelled",
    href: "https://github.com/acme/app/actions/runs/5/attempts/2",
    values: { failureRate: 0, successRate: 0, cancellationRate: 100, medianMinutes: 5 },
  });
  expect(samples.map((s) => s.values.failureRate)).toEqual([0, 100, 100, 100, 0]);
  expect(samples.at(-1)?.values.successRate).toBe(100);
  ctx.secretVault.deleteNamed(slot);
  await expect(readGoalEvidence(ctx, owner, source)).rejects.toThrow("Connect");
  expect(() => checkGoalSource(ctx, owner, source)).toThrow("Connect");
  state.orgMembers = [];
  expect(() => checkGoalSource(ctx, owner, null)).toThrow("no longer");
  expect(() => goalSources(ctx, owner, url)).toThrow("no longer");
  expect(ctx.fetchImpl).toHaveBeenCalledTimes(1);
});

it("measures an ordinary goal through HTTP before and after restart without a connector", async () => {
  const { ctx, state, addCrew, dataDir } = fixture();
  addCrew("ops", owner, [session("ops", 1, [turn, turn]), session("ops", 2, [turn, turn])]);
  addCrew("other", "someone", [session("other", 9, [])]);
  await ctx.close();
  savePersistedData(dataDir, {
    org: { initialized: true, orgName: "Local", teams: ["Engineering"] },
    state,
  });
  const proposal = {
    metric: "meanTurns",
    target: 1,
    guard: "medianMinutes",
    guardTarget: 1,
    sampleSize: 2,
    intervalHours: 24,
    rationale: "Both sessions used two model turns.",
  };
  const usage = { actualCostUsd: 0.01, inputTokens: 30, outputTokens: 10 };
  const model = vi
    .spyOn(models, "invokeGoalModel")
    .mockResolvedValueOnce({ ...usage, content: JSON.stringify(proposal) })
    .mockResolvedValue({
      ...usage,
      content: JSON.stringify({ finding: "Inspect steps that repeated model calls." }),
    });
  const boot = () =>
    createHorizonControlPlane({
      dataDir,
      allowLiveCli: true,
      skipCliProbes: true,
      nowMs: () => 70_000,
      fetchImpl: ctx.fetchImpl,
    });
  let cp = boot();
  onTestFinished(async () => {
    model.mockRestore();
    await cp.close();
  });
  let base = await cp.listen(0);
  async function post(path: string, body: unknown) {
    const res = await fetch(`${base}/api/goals${path}`, {
      method: "POST",
      headers: { authorization: `Bearer ${cp.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.ok).toBe(true);
    return (await res.json()) as Goal;
  }

  const draft = await post("", {
    objective: "Reduce model turns per session without increasing duration.",
  });
  expect(draft).toMatchObject({
    state: "draft",
    proposal,
    readings: [{ value: 2, guardValue: 1 }],
  });
  const revision = draft.revision;
  expect(await post(`/${draft.id}/approve`, { revision })).toMatchObject({
    state: "active",
    health: "at_risk",
  });
  await cp.close();
  for (const n of [3, 4])
    appendFileSync(
      join(dataDir, "sessions", "ops.jsonl"),
      `\n${JSON.stringify(session("ops", n))}`,
    );
  cp = boot();
  base = await cp.listen(0);
  const next = await post(`/${draft.id}/check`, { revision });
  expect(next).toMatchObject({
    state: "active",
    health: "on_track",
    proposal,
    readings: [
      { value: 2, guardValue: 1 },
      { value: 1, guardValue: 1, evidence: [{ id: "ops:s4" }, { id: "ops:s3" }] },
    ],
  });
  expect(ctx.fetchImpl).not.toHaveBeenCalled();
  expect(JSON.stringify(model.mock.calls)).not.toMatch(/private|secret|other:s9/);
});
