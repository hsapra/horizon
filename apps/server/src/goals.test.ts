import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Goal, GoalProposal } from "@horizon/core";
import { expect, it, vi } from "vitest";
import * as models from "./llm-adapter.js";
import { createHorizonControlPlane } from "./server.js";

it("keeps approved measurements and GitHub authority with their owner across restart", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "horizon-goals-"));
  const proposal: GoalProposal = {
    metric: "failureRate",
    target: 0,
    guard: "cancellationRate",
    guardTarget: 0,
    sampleSize: 2,
    intervalHours: 24,
    rationale: "Reduce failures without cancelling work.",
  };
  const usage = { actualCostUsd: 0.02, inputTokens: 100, outputTokens: 20 };
  const infer = vi
    .spyOn(models, "invokeGoalModel")
    .mockResolvedValueOnce({ ...usage, content: JSON.stringify(proposal) })
    .mockResolvedValue({
      ...usage,
      content: JSON.stringify({
        finding: "Both latest runs passed.",
        lesson: { kind: "procedure", text: "Compare independent runs." },
      }),
    });
  const repo = "acme/app";
  let latest = 2;
  const runs = () =>
    Response.json({
      workflow_runs: [latest, latest - 1].map((id) => ({
        id,
        run_attempt: 1,
        name: "Tests",
        status: "completed",
        repository: { full_name: repo },
        conclusion: id === 1 ? "failure" : "success",
        run_started_at: "2026-01-01T11:00:00Z",
        updated_at: "2026-01-01T11:01:00Z",
      })),
    });
  const github = vi.fn<typeof fetch>(async () => runs());
  const boot = () =>
    createHorizonControlPlane({
      dataDir,
      allowLiveCli: true,
      skipCliProbes: true,
      fetchImpl: github,
      nowMs: () => Date.parse("2026-01-01T12:00:00Z"),
    });
  let cp = boot();
  try {
    let url = await cp.listen(0);
    async function api<T>(token: string, path: string, body?: unknown, status = 200) {
      const res = await fetch(url + path, {
        method: body ? "POST" : "GET",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      expect(res.status, path).toBe(status);
      return res.json() as Promise<T>;
    }
    const admin = cp.adminToken;
    await api(admin, "/api/org/setup", { orgName: "Acme", adminName: "Admin" });
    async function joinTeam(role: "builder" | "member") {
      const { token } = await api<{ token: string }>(
        admin,
        "/api/auth/invite",
        { role, team: "Engineering" },
        201,
      );
      return api<{ sessionToken: string; session: { userId: string } }>("", "/api/auth/join", {
        token,
        name: role,
      });
    }
    const { sessionToken: owner, session } = await joinTeam("builder");
    const { sessionToken: member } = await joinTeam("member");
    const key = `personal:${session.userId}:github`;
    cp.secretVault.setNamed(key, "ghp_owner");
    cp.secretVault.setNamed("personal:usr_admin:github", "ghp_admin");
    cp.secretVault.setNamed("github", "ghp_shared");

    const goals = "/api/goals";
    const create = {
      objective: `Reduce CI failures in https://github.com/${repo}`,
      owner: "usr_admin",
    };
    await api("invalid", goals, undefined, 401);
    await api(member, goals, create, 403);
    await api(owner, goals, { ...create, budgetMicroUsd: 20_000_000 }, 400);
    const draft = await api<Goal>(owner, goals, create, 201);
    expect(draft).toMatchObject({
      state: "draft",
      budgetMicroUsd: 5_000_000,
      spentMicroUsd: 20_000,
      proposal,
      readings: [
        {
          value: 50,
          guardValue: 0,
          evidence: [{ id: "2:1" }, { id: "1:1" }],
        },
      ],
    });
    const path = `${goals}/${draft.id}`;
    const revision = draft.revision;
    expect(await api(admin, goals)).toEqual([]);
    const budgetMicroUsd = 8_500_001;
    await api(admin, `${path}/approve`, { revision, owner: session.userId, budgetMicroUsd }, 409);
    await api(member, `${path}/approve`, { revision }, 403);
    for (const invalid of [null, "1000000", 999_999, 1_000_000.5, Number.MAX_SAFE_INTEGER + 1]) {
      await api(owner, `${path}/approve`, { revision, budgetMicroUsd: invalid }, 400);
    }
    await api(owner, `${path}/approve`, { revision: revision + 1 }, 409);
    cp.secretVault.deleteNamed(key);
    await api(owner, `${path}/approve`, { revision }, 409);
    expect(await api(owner, goals)).toEqual([draft]);
    cp.secretVault.setNamed(key, "ghp_owner");
    const approved = await api<Goal>(owner, `${path}/approve`, {
      revision,
      budgetMicroUsd,
      proposal: { ...proposal, target: 100 },
      readings: [{ value: 0 }],
      health: "on_track",
    });
    expect(approved).toMatchObject({
      state: "active",
      budgetMicroUsd,
      spentMicroUsd: 40_000,
      proposal,
      health: "at_risk",
      readings: draft.readings,
    });
    const lesson = approved.lessons?.[0]?.seq;
    expect(lesson).toEqual(expect.any(Number));
    await api(admin, `${path}/share`, { revision, lesson }, 409);
    await api(member, `${path}/share`, { revision, lesson }, 403);
    await api(owner, `${path}/share`, { revision, lesson, text: "replacement" }, 400);
    await api(owner, `${path}/share`, { revision, lesson: -1 }, 400);
    const shared = await api<Goal>(owner, `${path}/share`, { revision, lesson });
    expect(shared.lessons?.[0]?.shared).toBe(true);
    const withdrawn = await api<Goal>(owner, `${path}/withdraw`, { revision, lesson });
    expect(withdrawn.lessons).toBeUndefined();
    await api(owner, `${path}/check`, { revision, budgetMicroUsd: 20_000_000 }, 400);
    await api(owner, `${path}/approve`, { revision, budgetMicroUsd: 20_000_000 }, 409);
    infer.mockResolvedValueOnce({
      ...usage,
      content: JSON.stringify({
        delegate: [{ objective: "Check failures" }, { objective: "Check cancellations" }],
      }),
    });
    latest = 3;
    const progress = await api<Goal>(owner, `${path}/check`, { revision });
    expect(progress).toMatchObject({
      state: "active",
      health: "on_track",
      budgetMicroUsd,
      spentMicroUsd: 120_000,
      tasks: [
        { parent: null, status: "done" },
        { objective: "Check failures", status: "done" },
        { objective: "Check cancellations", status: "done" },
      ],
      readings: [
        draft.readings[0],
        {
          value: 0,
          guardValue: 0,
          evidence: [{ id: "3:1" }, { id: "2:1" }],
          finding: "Both latest runs passed.",
        },
      ],
    });
    expect(cp.getState().crews).toEqual([]);
    await cp.close();
    cp = boot();
    url = await cp.listen(0);
    expect(await api(owner, goals)).toEqual([progress]);
    expect(await api(admin, goals)).toEqual([]);
    expect(cp.getState().crews).toEqual([]);

    // Revocation during the host read must fence the next model call as well.
    latest = 4;
    github.mockImplementationOnce(async () => {
      cp.secretVault.deleteNamed(key);
      return runs();
    });
    const revoked = await api<Goal>(owner, `${path}/check`, { revision });
    expect(revoked.blocker).toContain("GitHub");
    const blocked = await api<Goal>(owner, `${path}/check`, { revision });
    expect(blocked).toMatchObject({
      blocker: expect.stringContaining("GitHub"),
      health: "unknown",
      heldMicroUsd: 0,
      readings: revoked.readings,
    });
    expect(github).toHaveBeenCalledTimes(4);
    for (const [, init] of github.mock.calls)
      expect(new Headers(init?.headers).get("authorization")).toBe("Bearer ghp_owner");
    expect(infer).toHaveBeenCalledTimes(6);
    cp.secretVault.setNamed(key, "ghp_owner");
    const recovered = await api<Goal>(owner, `${path}/check`, { revision });
    expect(recovered.readings).toHaveLength(revoked.readings.length);
    expect(recovered.readings.at(-1)?.finding).toBe("Both latest runs passed.");
    expect(infer).toHaveBeenCalledTimes(7);
    expect(JSON.stringify(infer.mock.calls)).not.toContain("ghp_");
  } finally {
    await cp.close();
    infer.mockRestore();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
