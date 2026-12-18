import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { type Goal, measure } from "@horizon/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { checkGoalSource, goalSources, goalTools, readGoalEvidence } from "./goal-sources.js";
import * as models from "./llm-adapter.js";
import { savePersistedData } from "./persistence.js";
import { createHorizonControlPlane } from "./server.js";

const owner = "usr_admin";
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
  return { ctx, state, dataDir };
}

it("only offers explicit HTTPS repository links and rechecks membership and connection scope", async () => {
  const { ctx, state } = fixture();
  ctx.secretVault.setNamed("personal:other:github", "other");
  expect(() => goalSources(ctx, owner, url, true)).toThrow("Connect");
  const slot = `personal:${owner}:github`;
  ctx.secretVault.setNamed(slot, "personal");
  expect(() => goalSources(ctx, owner, url, false)).toThrow("company GitHub");
  ctx.secretVault.setNamed("github", "shared");
  expect(goalSources(ctx, owner, url, false).map((s) => s.id)).toEqual([
    "github.actions.v2:acme/app",
  ]);
  ctx.secretVault.deleteNamed("github");
  expect(
    goalSources(
      ctx,
      owner,
      "CI/CD acme/app http://github.com/me/app https://example.com/a/b https://github.com/a/.. https://github.com.evil.test/a/b",
      true,
    ),
  ).toEqual([]);
  expect(
    goalSources(
      ctx,
      owner,
      `${url}/pull/0 ${url}/pull/5/files ${url}/actions/../other ${url}/actions/runs/2 ${url}/pull/5?repo=other/app https://github.com/Acme/../actions`,
      true,
    ),
  ).toEqual([]);
  const choices = goalSources(ctx, owner, `Inspect [CI](${url})\n${url}/`, true);
  expect(choices.map((s) => s.id)).toEqual(["github.actions.v2:acme/app"]);
  expect(goalSources(ctx, owner, `[checks](${url}/actions/)`, true)).toEqual(choices);
  expect(goalSources(ctx, owner, `${url}/pull/5.`, true)).toEqual(choices);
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
  const samples = await readGoalEvidence(ctx, owner, source, true);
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
  await expect(readGoalEvidence(ctx, owner, source, true)).rejects.toThrow("Connect");
  expect(() => checkGoalSource(ctx, owner, source, true)).toThrow("Connect");
  state.orgMembers = [];
  expect(() => checkGoalSource(ctx, owner, null, true)).toThrow("no longer");
  expect(() => goalSources(ctx, owner, url, true)).toThrow("no longer");
  expect(ctx.fetchImpl).toHaveBeenCalledTimes(1);
});

it("excludes unstarted runs from every new metric while preserving approved v1 windows", async () => {
  const { ctx } = fixture();
  ctx.secretVault.setNamed(`personal:${owner}:github`, "personal");
  const [source] = goalSources(ctx, owner, url, true);
  if (!source) throw new Error("Missing source");
  const rows = ["success", "failure", "cancelled", "success", "skipped", "action_required"].map(
    (conclusion, i) => {
      const end = Date.UTC(2026, 0, i + 1);
      const minutes = i < 4 ? 2 * i + 1 : 0;
      return {
        id: i + 1,
        run_attempt: 1,
        repository: { full_name: "acme/app" },
        status: "completed",
        conclusion,
        run_started_at: new Date(end - minutes * 60_000).toISOString(),
        updated_at: new Date(end).toISOString(),
      };
    },
  );
  ctx.fetchImpl.mockImplementation(async () => Response.json({ workflow_runs: rows }));
  const current = await readGoalEvidence(ctx, owner, source, true);
  expect(current.map((r) => r.id)).toEqual(["4:1", "3:1", "2:1", "1:1"]);
  expect(measure(source, "successRate", current)).toBe(50);
  expect(measure(source, "failureRate", current)).toBe(25);
  expect(measure(source, "cancellationRate", current)).toBe(25);
  expect(measure(source, "medianMinutes", current)).toBe(4);

  const pinned = {
    ...source,
    id: "github.actions.v1:acme/app",
    label: "GitHub Actions · acme/app · All branches",
  };
  const old = await readGoalEvidence(ctx, owner, pinned, true);
  expect(old.map((r) => r.id)).toEqual(["6:1", "5:1", "4:1", "3:1", "2:1", "1:1"]);
  expect(measure(pinned, "successRate", old)).toBeCloseTo(100 / 3);
  expect(measure(pinned, "medianMinutes", old)).toBe(2);
  ctx.fetchImpl.mockResolvedValueOnce(Response.json({ workflow_runs: rows.slice(4) }));
  expect(await readGoalEvidence(ctx, owner, source, true)).toEqual([]);
  expect(() =>
    checkGoalSource(ctx, owner, { ...source, id: "github.actions.v3:acme/app" }, true),
  ).toThrow("Unknown");
});

it("runs horizon create through approval and resumes overdue work after a restart", async () => {
  const { ctx, state, dataDir } = fixture();
  const day = 86_400_000;
  let now = Date.parse("2026-12-01T12:00:00Z");
  const start = now;
  ctx.secretVault.setNamed(`personal:${owner}:github`, "owner-secret");
  ctx.fetchImpl.mockImplementation(async (target) => {
    if (String(target).includes("/issues?"))
      return Response.json([{ number: 12, title: "Failed tests", state: "open" }]);
    return Response.json({
      workflow_runs: [0, 1].map((n) => ({
        id: (now === start ? 2 : 4) - n,
        run_attempt: 1,
        name: "Tests",
        status: "completed",
        repository: { full_name: "acme/app" },
        conclusion: now === start && n === 1 ? "failure" : "success",
        run_started_at: new Date(now - 60_000 - n).toISOString(),
        updated_at: new Date(now - n).toISOString(),
      })),
    });
  });
  await ctx.close();
  savePersistedData(dataDir, {
    org: { initialized: true, orgName: "Local", teams: ["Engineering"] },
    state,
  });
  const proposal = {
    metric: "failureRate",
    target: 0,
    guard: "medianMinutes",
    guardTarget: 1,
    sampleSize: 2,
    intervalHours: 24,
    rationale: "One run failed.",
  };
  const usage = { actualCostUsd: 0.01, inputTokens: 30, outputTokens: 10 };
  const model = vi
    .spyOn(models, "invokeGoalModel")
    .mockResolvedValueOnce({ ...usage, content: JSON.stringify(proposal) })
    .mockResolvedValueOnce({
      ...usage,
      content: JSON.stringify({
        type: "tool_call",
        tool: "github.listIssues",
        args: { state: "open" },
      }),
    })
    .mockResolvedValue({
      ...usage,
      content: JSON.stringify({ finding: "Investigate failing tests." }),
    });
  const boot = () =>
    createHorizonControlPlane({
      dataDir,
      allowLiveCli: true,
      skipCliProbes: true,
      nowMs: () => now,
      fetchImpl: ctx.fetchImpl,
    });
  let cp = boot();
  onTestFinished(async () => {
    model.mockRestore();
    await cp.close();
  });
  let base = await cp.listen(0);
  const bin = fileURLToPath(new URL("../../../packages/cli/dist/cli.js", import.meta.url));
  async function cli<T>(token: string, ...args: string[]) {
    const { stdout } = await promisify(execFile)(process.execPath, [bin, ...args], {
      cwd: dataDir,
      env: { HORIZON_TOKEN: token, HORIZON_URL: base },
      timeout: 5000,
    });
    return JSON.parse(stdout) as T;
  }
  const otherCreated = (await (
    await fetch(`${base}/api/org/members`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${cp.adminToken}`,
      },
      body: JSON.stringify({ name: "Other builder", role: "builder", teams: [] }),
    })
  ).json()) as { member: { id: string } };
  const other = cp.sessionStore.issue({
    userId: otherCreated.member.id,
    role: "builder",
    name: "Other builder",
    teams: [],
  });
  const draft = await cli<Goal>(
    cp.adminToken,
    "create",
    `Reduce failures in ${url}/pull/5 without increasing duration.`,
  );
  expect(draft).toMatchObject({
    state: "draft",
    proposal,
    readings: [{ value: 50, guardValue: 1 }],
  });
  const approve = ["goal", draft.id, "approve", "--revision", String(draft.revision)];
  await expect(cli(other, ...approve)).rejects.toThrow("HTTP 409");
  expect(model).toHaveBeenCalledTimes(1);
  const approved = await cli<Goal>(cp.adminToken, ...approve);
  expect(approved).toMatchObject({
    state: "active",
    health: "at_risk",
    nextCheckAt: now + day,
    spentMicroUsd: 30_000,
  });
  const nextTurn = JSON.parse(model.mock.calls[2]?.[1].messages[1]?.content ?? "{}");
  expect(nextTurn.observations[0]).toMatchObject({
    tool: "github.listIssues",
    args: { state: "open" },
    result: { repo: "acme/app", issues: [{ number: 12 }] },
  });
  await cp.close();
  now += day;
  cp = boot();
  base = await cp.listen(0);
  // No manual check. The overdue approved reading wakes the investigation.
  await vi.waitFor(() => expect(model).toHaveBeenCalledTimes(4));
  expect(await cli(other, "goals")).toEqual([]);
  const [next] = await cli<Goal[]>(cp.adminToken, "goals");
  expect(next).toMatchObject({
    id: draft.id,
    state: "active",
    health: "on_track",
    spentMicroUsd: 40_000,
    nextCheckAt: now + day,
    proposal,
    readings: [
      { value: 50, guardValue: 1 },
      { value: 0, guardValue: 1, evidence: [{ id: "4:1" }, { id: "3:1" }] },
    ],
  });
  expect(next?.readings[0]).toEqual(approved.readings[0]);
  expect(existsSync(join(dataDir, ".horizon"))).toBe(false);
  expect(ctx.fetchImpl.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
    "/repos/acme/app/actions/runs",
    "/repos/acme/app/actions/runs",
    "/repos/acme/app/issues",
    "/repos/acme/app/actions/runs",
  ]);
  expect(JSON.stringify(model.mock.calls)).not.toContain("owner-secret");
}, 15_000);

it("pins connector reads to the approved repository and rechecks the owner's credential", async () => {
  const { ctx } = fixture();
  const slot = `personal:${owner}:github`;
  ctx.secretVault.setNamed(slot, "scoped-secret");
  const [source] = goalSources(ctx, owner, url, true);
  if (!source) throw new Error("Missing source");
  const tools = goalTools(ctx, owner, source, true);
  expect(tools.map((t) => t.effect)).toEqual(["read", "read"]);
  const tool = tools.find((t) => t.name === "github.listIssues");
  expect(tool?.validate({ state: "open", repo: "someone/else" })).toBe(false);
  ctx.fetchImpl.mockResolvedValueOnce(
    Response.json([{ number: 12, title: "Problem", state: "open" }]),
  );
  expect(await tool?.execute({ state: "open" }, "op")).toMatchObject({
    repo: "acme/app",
    issues: [{ number: 12 }],
  });
  const [target, options] = ctx.fetchImpl.mock.calls[0] ?? [];
  expect(String(target)).toBe(
    "https://api.github.com/repos/acme/app/issues?state=open&per_page=10",
  );
  expect(new Headers(options?.headers).get("authorization")).toBe("Bearer scoped-secret");
  expect(options?.redirect).toBe("error");
  ctx.secretVault.deleteNamed(slot);
  await expect(tool?.execute({ state: "open" }, "op")).rejects.toThrow("Connect");
  expect(ctx.fetchImpl).toHaveBeenCalledTimes(1);
});
