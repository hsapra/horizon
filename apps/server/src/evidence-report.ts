import type { GoalSource } from "@horizon/core";
import type { GoalTool } from "@horizon/runtime";
import { ProgramRejected, runIsolatedProgram } from "./isolated-program.js";

// The host checks a complete ordering (including ties) independently. Code
// sees only numeric pairs. It cannot write the report, choose its inputs,
// see identifiers, grant permissions, or supply a model decision.
export function evidenceReport(source: GoalSource, image: string): GoalTool {
  return {
    name: "rank_evidence",
    scope: "personal",
    effect: "read",
    reportVersion: `worst-first.v1/${image}`,
    description:
      "Optional on-track report automation. After repeated checks you can submit pure Python def solve(data) to order sample indices by worst primary then worst guard. Successful independent checks on two windows enable automatic summaries. Every result is checked. Other investigations still require the lead.",
    inputSchema:
      "{code:string} data is a list of [primaryRisk,guardRisk] numeric pairs, higher is worse. Return all zero-based indices in descending lexicographic risk order, breaking ties by smaller index first.",
    validate: ({ code, ...extra }) =>
      typeof code === "string" &&
      !!code.trim() &&
      code.length <= 4096 &&
      !Object.keys(extra).length,
    async execute({ code }, _id, samples, contract) {
      if (!samples?.length || !contract || typeof code !== "string")
        throw new Error("Missing approved report contract");
      const pairs = samples.map((sample) =>
        [contract.metric, contract.guard].map(
          (key) =>
            Number(sample.values[key]) * (source.metrics[key]?.direction === "lower" ? 1 : -1),
        ),
      );
      let output: unknown;
      try {
        output = await runIsolatedProgram(image, code, pairs);
      } catch (error) {
        if (error instanceof ProgramRejected) return { rejected: error.message };
        throw error;
      }
      if (
        !Array.isArray(output) ||
        output.length !== samples.length ||
        new Set(output).size !== samples.length ||
        !output.every((i) => Number.isInteger(i) && i >= 0 && i < samples.length)
      )
        return { rejected: "Invalid permutation" };
      for (let index = 1; index < output.length; index++) {
        const before = Number(output[index - 1]);
        const after = Number(output[index]);
        const a = pairs[before];
        const b = pairs[after];
        if (
          !a ||
          !b ||
          (Number(a[0]) - Number(b[0]) || Number(a[1]) - Number(b[1]) || after - before) < 0
        )
          return { rejected: "Incorrect ordering" };
      }
      const top = output.slice(0, 3).map((i) => samples[i]?.label);
      return {
        finding: `Highest-risk samples in this ${samples.length}-sample window · ${top.join(" · ")}`,
        order: output,
      };
    },
  };
}
