import type { Goal } from "@horizon/core";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { createControlPlane } from "../../api/controlPlane";
import { GoalCard } from "./GoalCard";
import { NewGoal } from "./NewGoal";

const evidence = (a: number, b: number) => [
  { id: `raw-${a}`, label: `Review ${a}`, href: `https://example.org/reviews/${a}` },
  { id: `raw-${b}`, label: `Review ${b}` },
];
const baseline = { seq: 1, observedAt: 1000, value: 50, guardValue: 18, evidence: evidence(4, 3) };
const draft: Goal = {
  id: "goal",
  objective: "Reduce corrections without hurting quality",
  source: {
    id: "internal-source",
    label: "Support reviews",
    tools: [
      { tool: "reviews", effect: "read", scope: "personal", description: "View replies" },
      {
        tool: "note",
        effect: "write",
        scope: "service",
        description: "Add a note",
        costMicroUsd: 25_000,
      },
    ],
    metrics: {
      correctionRate: { label: "Corrections", unit: "%", direction: "lower", aggregate: "mean" },
      quality: { label: "QA score", unit: "points", direction: "higher", aggregate: "median" },
    },
  },
  revision: 1,
  state: "draft",
  health: "unknown",
  budgetMicroUsd: 5_000_000,
  spentMicroUsd: 25_000,
  heldMicroUsd: 0,
  proposal: {
    metric: "correctionRate",
    target: 0,
    guard: "quality",
    guardTarget: 15,
    intervalHours: 6,
    sampleSize: 2,
    rationale: "Check repeat corrections.",
  },
  readings: [baseline],
};
function render(goal: Goal) {
  return renderToStaticMarkup(
    <GoalCard goal={goal} api={createControlPlane()} onRefresh={() => {}} />,
  );
}

describe("measured goals", () => {
  it("shows a contradicted prediction with units and keeps it out of sharing", () => {
    const html = render({
      ...draft,
      state: "active",
      lessons: [
        {
          kind: "hypothesis",
          text: "Early review may help.",
          seq: 10,
          reading: 1,
          learnedAt: 1000,
          shared: false,
          forecast: { metric: "correctionRate", value: 0 },
          checked: { reading: 11, actual: 50 },
        },
      ],
    });
    expect(html).toContain("Contradicted");
    expect(html).toContain("Forecast for Corrections 0% · Measured 50%");
    expect(html).not.toContain("Share lesson");
  });

  it("uses one objective and requires review before activation", () => {
    const html = renderToStaticMarkup(
      <NewGoal api={createControlPlane()} onCreated={() => {}} onCancel={() => {}} />,
    );
    expect(html).toContain("Propose measurement");
    expect(html).toContain("<textarea");
    expect(html).not.toMatch(/General crew|Launch|owner\/repository|GitHub Actions|<input/);
  });

  it("asks for feedback without offering approval when discovery needs a source", () => {
    const html = render({
      ...draft,
      source: null,
      proposal: null,
      readings: [],
      blocker: "Which reviews?",
    });
    expect(html).toContain("Which reviews?");
    expect(html).toContain("Requested changes");
    expect(html).not.toMatch(/Approve|Evidence|Baseline/);
  });

  it("renders untrusted links as plain evidence labels", () => {
    const sample = { id: "raw", label: "Private note", href: "javascript:alert(1)" };
    const html = render({ ...draft, readings: [{ ...baseline, evidence: [sample] }] });
    expect(html).toContain(">Private note</span>");
    expect(html).not.toContain("javascript:");
  });

  it("shows the proposed target and prevents approval without a guard reading", () => {
    const html = render({ ...draft, readings: [{ ...baseline, guardValue: null }] });
    expect(html).toContain("Proposed ≤ 0%");
    expect(html).toContain("Unknown");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Approve &amp; monitor/);
    expect(html).not.toContain("Check now");
  });

  it("offers the draft allowance for approval and shows the exact approved total thereafter", () => {
    const proposed = render(draft);
    expect(proposed).toContain("Discovery usage $0.025 of $5");
    expect(proposed).toContain("Total budget including discovery (USD)");
    expect(proposed).toMatch(/<input[^>]+inputMode="decimal"[^>]+value="5"/i);
    const approved = render({ ...draft, state: "active", budgetMicroUsd: 8_500_001 });
    expect(approved).toContain("Goal usage $0.025 of $8.500001");
    expect(approved).not.toContain("Total budget");
    expect(approved).not.toContain("<input");
    for (const html of [proposed, approved]) {
      expect(html).toContain("Read · Personal account · View replies</li>");
      expect(html).toContain("Write · Service account · Add a note · $0.025 per call");
    }
  });

  it("shows a real zero and the breached guard without implying completion", () => {
    const html = render({
      ...draft,
      state: "active",
      health: "guard_breached",
      readings: [
        baseline,
        { seq: 2, observedAt: Date.now(), value: 0, guardValue: 12, evidence: evidence(6, 5) },
      ],
    });
    expect(html).toContain("Guard breached");
    expect(html).toContain("Baseline 50%");
    expect(html).toContain("Support reviews");
    expect(html).toContain("Corrections (mean)");
    expect(html).toContain("QA score (median) ≥ 15 points (last 12 points)");
    expect(html).toContain(">Review 5</span>");
    expect(html).not.toMatch(/internal-source|raw-/);
    expect(html).toContain('aria-valuenow="0"');
    expect(html).toContain("https://example.org/reviews/6");
    expect(html).toContain("Pause");
    expect(html).not.toContain("Approve");
  });

  it("keeps a verified guard breach visible when the model cannot explain it", () => {
    const html = render({
      ...draft,
      state: "active",
      health: "guard_breached",
      checkedAt: Date.now(),
      blocker: "Model unavailable",
      readings: [
        baseline,
        { seq: 2, observedAt: Date.now(), value: 0, guardValue: 12, evidence: evidence(6, 5) },
      ],
    });
    expect(html).toContain("Active · Guard breached");
    expect(html).toContain("Blocked");
    expect(html).toContain("Model unavailable");
    expect(html).toContain("Last check");
    expect(html).not.toContain("Last known result");
  });

  it("keeps small improvements visible in the chart and summary", () => {
    const html = render({
      ...draft,
      state: "active",
      readings: [
        { ...baseline, value: 0.00455 },
        { ...baseline, seq: 2, value: 0.0022 },
      ],
    });
    expect(html).toContain("Baseline 0.00455%");
    expect(html).toContain('aria-valuemax="0.00455"');
    expect(html).toContain("0.0022%");
    expect(html).not.toContain("<polyline");
    expect(html.match(/<circle[^>]+r="3"/g)).toHaveLength(2);
  });

  it("shows delegated questions and results without repeating the main finding", () => {
    const root = {
      id: 3511,
      parent: null,
      status: "done" as const,
      objective: "Review corrections",
      result: "Root finding",
    };
    expect(render({ ...draft, tasks: [root] })).not.toContain("Crew assignments");
    const html = render({
      ...draft,
      state: "active",
      readings: [{ ...baseline, finding: root.result }],
      tasks: [
        root,
        { id: 3512, parent: root.id, objective: "Which team?", status: "done", result: "Support" },
      ],
    });
    expect(html).toContain("Crew assignments · 2");
    expect(html).toContain("Which team?");
    expect(html).toContain(">done</span>");
    expect(html).toContain(">Support</p>");
    expect(html.match(/Root finding/g)).toHaveLength(1);
    expect(html).not.toMatch(/3511|3512/);
  });

  it("distinguishes observations in the same minute even if both values match", () => {
    const html = render({
      ...draft,
      state: "active",
      readings: [baseline, { ...baseline, seq: 2, observedAt: 2000, evidence: evidence(6, 5) }],
    });
    const labels = [...html.matchAll(/<option [^>]*>([^<]+)/g)].map((match) => match[1]);
    expect(new Set(labels).size).toBe(2);
  });

  it("selects the latest journal entry when two windows share a source timestamp", () => {
    const html = render({
      ...draft,
      state: "active",
      readings: [baseline, { ...baseline, seq: 8, evidence: evidence(6, 5) }],
    });
    expect(html).toContain('<option value="8" selected="">');
    expect(html).toContain("/reviews/6");
    expect(html).not.toContain("/reviews/4");
  });

  it("retains evidence and outstanding usage after cancellation without offering new actions", () => {
    const html = render({ ...draft, state: "closed", heldMicroUsd: 1_000_000 });
    expect(html).toContain("Evidence");
    expect(html).toContain("$1 held");
    expect(html).not.toContain("<button");
  });

  it("downgrades an on-track snapshot whose sample has since expired", () => {
    const html = render({ ...draft, state: "active", health: "on_track" });
    expect(html).toContain("Active · Unverified");
    expect(html).toContain("Last known result");
    expect(html).not.toContain("On track");
  });

  it("keeps the original finding and labels an expired observation as historical", () => {
    const html = render({
      ...draft,
      state: "active",
      blocker: "Check source access",
      nextCheckAt: 3000,
    });
    expect(html).toContain("Check repeat corrections.");
    expect(html).toContain("Last known result");
    expect(html).toContain("Check source access");
    expect(html).toContain("Next check");
    expect(html).not.toContain("On track");
  });
});
