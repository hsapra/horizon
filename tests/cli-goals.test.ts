import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { runCliAsync } from "../src/cli/index.js";
import { type UtcTimestamp, parseUtcTimestamp } from "../src/core/ids.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeClock(startIso = "2026-06-03T12:00:00.000Z"): () => UtcTimestamp {
  let ms = Date.parse(startIso);
  return () => {
    const ts = parseUtcTimestamp(new Date(ms).toISOString());
    if (!ts) throw new Error("Invalid clock");
    ms += 1_000;
    return ts;
  };
}

describe("Session 7: Persistent Goal CLI (create, run, inspect, pause, resume, cancel)", () => {
  it("executes full goal lifecycle across persistent SQLite CLI invocations and produces useful read-only inspection output", async () => {
    const dir = makeTempDir("horizon-s7-cli-");
    const dbPath = join(dir, "horizon.sqlite");
    const workspace = join(dir, "sample-repo");
    mkdirSync(join(workspace, "src"), { recursive: true });
    writeFileSync(join(workspace, "src", "app.ts"), "export const answer = 42;\n", "utf8");
    writeFileSync(join(workspace, "README.md"), "# Sample Repo\n", "utf8");

    const clock = makeClock();

    // 1. goal create
    const created = await runCliAsync(
      [
        "goal",
        "create",
        "--db",
        dbPath,
        "--id",
        "goal-cli-1",
        "--objective",
        "Inspect sample repository structure",
        "--scope",
        "repo",
        "--budget-calls",
        "10",
        "--json",
      ],
      { clock },
    );
    expect(created.exitCode).toBe(0);
    expect(JSON.parse(created.stdout).goal.lifecycleState).toBe("active");

    // 2. goal run (immediate useful read-only inspection via gateway)
    const run1 = await runCliAsync(
      ["goal", "run", "--db", dbPath, "--id", "goal-cli-1", "--workspace", workspace, "--json"],
      { clock },
    );
    expect(run1.exitCode).toBe(0);
    const runPayload = JSON.parse(run1.stdout);
    expect(runPayload.activation.status).toBe("completed");
    expect(runPayload.deliverableIds.length).toBe(1);
    expect(runPayload.activation.finalOutput.filesDiscovered).toContain("src/app.ts");

    // 3. goal inspect
    const inspected = await runCliAsync(
      ["goal", "inspect", "--db", dbPath, "--id", "goal-cli-1", "--json"],
      { clock },
    );
    expect(inspected.exitCode).toBe(0);
    const inspectPayload = JSON.parse(inspected.stdout);
    expect(inspectPayload.activationsCount).toBe(1);
    expect(inspectPayload.invocationsCount).toBe(2);
    expect(inspectPayload.goal.lifecycleState).toBe("active");

    // 4. goal pause -> running while paused is rejected!
    const paused = await runCliAsync(
      [
        "goal",
        "pause",
        "--db",
        dbPath,
        "--id",
        "goal-cli-1",
        "--reason",
        "Maintenance hold",
        "--json",
      ],
      { clock },
    );
    expect(paused.exitCode).toBe(0);
    expect(JSON.parse(paused.stdout).goal.lifecycleState).toBe("paused");

    const blockedRun = await runCliAsync(
      ["goal", "run", "--db", dbPath, "--id", "goal-cli-1", "--workspace", workspace],
      { clock },
    );
    expect(blockedRun.exitCode).toBe(1);
    expect(blockedRun.stderr).toContain("GOAL_NOT_EXECUTABLE");

    // 5. goal resume
    const resumed = await runCliAsync(
      ["goal", "resume", "--db", dbPath, "--id", "goal-cli-1", "--json"],
      { clock },
    );
    expect(resumed.exitCode).toBe(0);
    expect(JSON.parse(resumed.stdout).goal.lifecycleState).toBe("active");

    // 6. goal cancel -> closes cleanly with outcome=cancelled
    const cancelled = await runCliAsync(
      [
        "goal",
        "cancel",
        "--db",
        dbPath,
        "--id",
        "goal-cli-1",
        "--reason",
        "No longer needed",
        "--json",
      ],
      { clock },
    );
    expect(cancelled.exitCode).toBe(0);
    const cancelPayload = JSON.parse(cancelled.stdout);
    expect(cancelPayload.goal.lifecycleState).toBe("closed");
    expect(cancelPayload.goal.outcome).toBe("cancelled");
  });
});
