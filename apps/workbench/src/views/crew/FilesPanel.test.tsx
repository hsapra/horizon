import type { HarnessArtifact, SessionRecord, TraceEvent } from "@horizon/core";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { FilesPanel } from "./FilesPanel";

it("shows only recorded runs of this crew and path across revisions, without inferring zero from missing traces", () => {
  const file: HarnessArtifact = {
    id: "file",
    crewId: "crew-a",
    path: "scripts/task.py",
    kind: "script",
    authoredBy: "crew",
    updatedAt: "today",
    runsLast7d: 0,
    tokenCostUsd: 0,
    summary: "Generate report",
    content: "print(1)",
  };
  const now = Date.now();
  const run: TraceEvent = {
    seq: 1,
    atMs: now,
    kind: "tool_call",
    tool: "sandbox.runCode",
    scope: "service",
    effect: "read",
    args: { path: file.path },
    result: { exitCode: 0 },
    provenance: [{ path: "/", kind: "recorded" }],
  };
  const session: SessionRecord = {
    sessionId: "first",
    crewId: file.crewId,
    startedAtMs: now,
    configVersion: "old",
    mode: "live",
    scope: "service",
    outcome: { passed: true, primaryScore: 1, counterMetric: 0 },
    events: [
      run,
      {
        ...run,
        seq: 2,
        tool: `program:${file.path}`,
        args: {},
        result: { status: "needs_judgment" },
      },
      { ...run, seq: 3, result: { exitCode: 1 } },
      { ...run, seq: 4, scope: "personal" },
      { ...run, seq: 5, atMs: now - 8 * 86_400_000 },
      { ...run, seq: 6, args: { path: "other/task.py" } },
      { ...run, seq: 7, result: { exitCode: 0, timedOut: true } },
    ],
  };
  const show = (sessions: SessionRecord[]) =>
    renderToStaticMarkup(<FilesPanel artifacts={[file]} sessions={sessions} />);
  expect(
    show([session, { ...session, crewId: "crew-b" }, { ...session, mode: "replay" }]),
  ).toContain("2 recorded runs in 7d · all revisions");
  expect(show([])).not.toContain("runs in 7d");
});
