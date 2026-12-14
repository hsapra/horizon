import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runClosedBootstrapLoop } from "@horizon/meta";
import { callLocalClaudeCli } from "./claude-provider.js";

/**
 * Universal NL Crew Creation + Built-in Counterfactual World Sim + Closed Meta-Loop.
 * Zero hardcoded crews, personas, or tickets — works for any natural-language brief.
 */
export async function runCreateCrew(options: {
  readonly brief: string;
  readonly model: string;
  readonly horizonDays: number;
  readonly outDir?: string;
}): Promise<void> {
  const result = await runClosedBootstrapLoop({
    brief: options.brief,
    horizonDays: options.horizonDays,
    callLlm: async (prompt) => {
      const res = await callLocalClaudeCli({
        model: options.model,
        estimatedMaxCostUsd: 0.1,
        messages: [{ role: "user", content: prompt }],
      });
      return { content: res.content, costUsd: res.actualCostUsd };
    },
    onLog: (line) => {
      process.stdout.write(`${line}\n`);
    },
  });

  const slug =
    result.plan.crew.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "crew";
  const crewDir = options.outDir ?? join(process.cwd(), ".horizon", "crews", slug);
  await mkdir(crewDir, { recursive: true });
  await writeFile(
    join(crewDir, "crew.json"),
    JSON.stringify({ ...result.plan.crew, activeSkill: result.activeSkill }, null, 2),
    "utf8",
  );
  await writeFile(
    join(crewDir, "world-blueprint.json"),
    JSON.stringify(result.plan.world, null, 2),
    "utf8",
  );
  await writeFile(
    join(crewDir, "meta-loop-report.json"),
    JSON.stringify(
      {
        v1Grade: result.v1.grade,
        patch: result.proposal.patch,
        v2Grade: result.v2.grade,
        promotion: result.promotion,
        totalCostUsd: result.totalCostUsd,
      },
      null,
      2,
    ),
    "utf8",
  );

  process.stdout.write("\n================ Horizon Closed Meta-Loop Summary ================\n");
  process.stdout.write(`Crew: ${result.plan.crew.name} (${options.horizonDays} virtual days)\n`);
  process.stdout.write(
    `v1 -> v2 KPI: ${result.v1.grade.primaryScore.toFixed(2)} -> ${result.v2.grade.primaryScore.toFixed(2)} | Counter-metric: ${result.v1.grade.negativeCounterMetric.toFixed(2)} -> ${result.v2.grade.negativeCounterMetric.toFixed(2)}\n`,
  );
  process.stdout.write(
    `Promotion verdict: ${result.promotion.decision.toUpperCase()} — ${result.promotion.reason}\n`,
  );
  process.stdout.write(
    `Total LLM cost: $${result.totalCostUsd.toFixed(4)} | Saved to: ${crewDir}\n`,
  );
}
