import { describe, expect, it, vi } from "vitest";
import { readWorkflowRuns } from "./connectors.js";

const run = {
  id: 42,
  run_attempt: 2,
  name: "Tests",
  status: "completed",
  conclusion: "failure",
  repository: { full_name: "Acme/App" },
  run_started_at: "2026-01-01T09:00:00Z",
  updated_at: "2026-01-01T09:02:00Z",
};

describe("GitHub Actions evidence", () => {
  it("pins the host, repository and completed window and preserves attempt identity", async () => {
    const request = vi.fn(async () => Response.json({ workflow_runs: [run] }));
    const runs = await readWorkflowRuns("acme/app", "test-token", request);
    expect(request).toHaveBeenCalledWith(
      "https://api.github.com/repos/acme/app/actions/runs?status=completed&per_page=50",
      expect.objectContaining({
        redirect: "error",
        headers: expect.objectContaining({ authorization: "Bearer test-token" }),
      }),
    );
    expect(runs).toEqual([
      {
        id: 42,
        attempt: 2,
        workflow: "Tests",
        conclusion: "failure",
        startedAt: Date.parse(run.run_started_at),
        updatedAt: Date.parse(run.updated_at),
      },
    ]);
  });

  it.each([
    { repository: { full_name: "other/app" } },
    { repository: null },
    { status: "in_progress" },
    { conclusion: "completed" },
    { updated_at: "2026-01-01T08:00:00Z" },
    { run_started_at: "invalid" },
    { run_attempt: 0 },
    { id: run.id, run_attempt: 3 },
  ])("rejects the entire receipt with invalid evidence %j", async (override) => {
    const rows = [run, { ...run, id: 43, ...override }];
    await expect(
      readWorkflowRuns("acme/app", "token", async () => Response.json({ workflow_runs: rows })),
    ).rejects.toThrow("Invalid GitHub Actions evidence");
  });

  it("rejects path traversal before using the credential", async () => {
    const request = vi.fn<typeof fetch>();
    await expect(readWorkflowRuns("../app", "token", request)).rejects.toThrow("owner/name");
    expect(request).not.toHaveBeenCalled();
  });
});
