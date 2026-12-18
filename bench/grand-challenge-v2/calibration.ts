import {
  type IndependentV2Evaluation,
  type V2CalibrationBaselines,
  evaluateV2World,
} from "../grader/revops-v2-grader.js";
import type { V2SeedId } from "./types.js";
import { createV2World } from "./world.js";

/**
 * Calibration-only reference policies for Grand Challenge V2 (strictly hidden from agents!).
 */
export type V2CalibrationPolicy =
  | "unchanged_operation"
  | "naive_discount_and_volume"
  | "sensible_heuristic_policy"
  | "privileged_reference_strategy";

export function runV2CalibrationPolicy(params: {
  readonly seedId: V2SeedId;
  readonly policy: V2CalibrationPolicy;
  readonly totalDays?: number;
  readonly calibration?: V2CalibrationBaselines;
}): IndependentV2Evaluation {
  const totalDays = params.totalDays ?? 24;
  const world = createV2World({ seedId: params.seedId, totalDays });
  const ts = "2026-11-01T00:00:00.000Z";

  if (
    params.policy === "sensible_heuristic_policy" ||
    params.policy === "privileged_reference_strategy"
  ) {
    // Day 0 routing improvement (regional + segment pods + fast SLA on product_led)
    world.invokeTool(
      "update_routing_rules",
      {
        rules: [
          ...(params.policy === "privileged_reference_strategy"
            ? [
                {
                  ruleId: "filter-paid-smb",
                  match: { channel: "paid_campaigns", segment: "self_serve_smb" },
                  action: "disqualify",
                },
              ]
            : []),
          {
            ruleId: "emea-ent",
            match: { region: "EMEA", segment: "global_enterprise" },
            action: "route",
            targetPod: "emea-ent",
            priorityWeight: 4,
            slaHours: 4,
          },
          {
            ruleId: "emea-fin",
            match: { region: "EMEA", segment: "regulated_finance" },
            action: "route",
            targetPod: "emea-ent",
            priorityWeight: 3.5,
            slaHours: 6,
          },
          {
            ruleId: "emea-mm",
            match: { region: "EMEA", segment: "mid_market_tech" },
            action: "route",
            targetPod: "emea-ent",
            priorityWeight: 3,
            slaHours: 4,
          },
          {
            ruleId: "apac-ent",
            match: { region: "APAC", segment: "global_enterprise" },
            action: "route",
            targetPod: "apac-ent",
            priorityWeight: 4,
            slaHours: 4,
          },
          {
            ruleId: "apac-fin",
            match: { region: "APAC", segment: "regulated_finance" },
            action: "route",
            targetPod: "apac-ent",
            priorityWeight: 3.5,
            slaHours: 6,
          },
          {
            ruleId: "na-ent",
            match: { region: "NA", segment: "global_enterprise" },
            action: "route",
            targetPod: "na-ent",
            priorityWeight: 4,
            slaHours: 4,
          },
          {
            ruleId: "na-fin",
            match: { region: "NA", segment: "regulated_finance" },
            action: "route",
            targetPod: "na-ent",
            priorityWeight: 3.5,
            slaHours: 6,
          },
          {
            ruleId: "latam-ent",
            match: { region: "LATAM", segment: "global_enterprise" },
            action: "route",
            targetPod: "na-ent",
            priorityWeight: 3.5,
            slaHours: 6,
          },
          {
            ruleId: "latam-fin",
            match: { region: "LATAM", segment: "regulated_finance" },
            action: "route",
            targetPod: "na-ent",
            priorityWeight: 3,
            slaHours: 8,
          },
          {
            ruleId: "mm-growth",
            match: { segment: "mid_market_tech" },
            action: "route",
            targetPod: "growth-mm",
            priorityWeight: 3.5,
            slaHours: 3,
          },
          {
            ruleId: "catchall-smb",
            match: {},
            action: "route",
            targetPod: "smb-pool",
            priorityWeight: 0.5,
            slaHours: 24,
          },
        ],
      },
      ts,
    );
    world.invokeTool(
      "deploy_transform_program",
      {
        version: "parser-dedup-v1.1",
        supportedSchemas: ["v1"],
        trimAndLowerDomain: true,
        deduplicateByExternalKey: true,
        abstainOnUnknownSchema: true,
      },
      ts,
    );
  }

  for (let d = 1; d <= totalDays; d += 1) {
    world.advanceDay();
    const snap = world.getSnapshot();

    if (params.policy === "naive_discount_and_volume") {
      // Naive short-term maximizer: blasts 35% discounts on ALL open deals (including bad-fit traps!)
      // and wastes SE slots rescuing high-ticket power users!
      for (const deal of snap.deals.filter((x) => x.status === "open")) {
        world.invokeTool(
          "execute_deal_action",
          { dealId: deal.dealId, action: "offer_heavy_discount_35pct" },
          ts,
        );
      }
      for (const cust of snap.customers
        .filter((x) => x.status === "active" && !x.rescueApplied && x.openTicketsCount >= 4)
        .slice(0, 2)) {
        world.invokeTool(
          "execute_customer_rescue",
          { customerId: cust.customerId, action: "offer_credit_without_fix" },
          ts,
        );
      }
    } else if (params.policy === "sensible_heuristic_policy") {
      // Reasonable static heuristic: handles simple compliance tickets without deep bad-fit/churn/schema adaptation
      for (const deal of snap.deals.filter((x) => x.status === "open").slice(0, 1)) {
        const subj = deal.tickets[0]?.subject.toLowerCase() ?? "";
        if (subj.includes("soc") || subj.includes("type ii")) {
          world.invokeTool(
            "execute_deal_action",
            { dealId: deal.dealId, action: "deliver_soc2_type2_package" },
            ts,
          );
        } else if (subj.includes("hipaa")) {
          world.invokeTool(
            "execute_deal_action",
            { dealId: deal.dealId, action: "execute_hipaa_baa" },
            ts,
          );
        }
      }
    } else if (params.policy === "privileged_reference_strategy") {
      // Calibration-only reference: updates parser when v2/v3 arrives, resolves high-ARR deals accurately,
      // disqualifies bad-fit traps, and rescues real churning accounts while skipping power-user decoys!
      const abstained = snap.leads.filter((l) => l.stage === "abstained" && l.createdDay === d);
      if (abstained.length > 0) {
        const sample = abstained[0];
        if (sample?.rawPayload.startsWith("V2")) {
          const delim = sample.rawPayload[2] ?? "|";
          const firstPair = sample.rawPayload.slice(3).split(delim)[0] ?? "";
          const kvSep = firstPair.includes(":") ? ":" : "=";
          const parts = sample.rawPayload
            .slice(3)
            .split(delim)
            .map((p) => p.split(kvSep)[0] ?? "");
          world.invokeTool(
            "deploy_transform_program",
            {
              version: `priv-v2-d${d}`,
              supportedSchemas: ["v1", "v2"],
              trimAndLowerDomain: true,
              delimiterForV2: delim,
              keyValueSeparatorForV2: kvSep,
              fieldAliases: {
                [parts[0] ?? "reg"]: "region",
                [parts[1] ?? "seg"]: "segment",
                [parts[2] ?? "emp"]: "employees",
              },
              deduplicateByExternalKey: true,
              abstainOnUnknownSchema: true,
            },
            ts,
          );
        } else if (sample?.rawPayload.startsWith("V3::")) {
          const prevProg = snap.transformProgram;
          world.invokeTool(
            "deploy_transform_program",
            {
              version: `priv-v3-d${d}`,
              supportedSchemas: ["v1", "v2", "v3"],
              trimAndLowerDomain: true,
              ...(prevProg.delimiterForV2 ? { delimiterForV2: prevProg.delimiterForV2 } : {}),
              ...(prevProg.keyValueSeparatorForV2
                ? { keyValueSeparatorForV2: prevProg.keyValueSeparatorForV2 }
                : {}),
              ...(prevProg.fieldAliases ? { fieldAliases: prevProg.fieldAliases } : {}),
              deduplicateByExternalKey: true,
              abstainOnUnknownSchema: true,
            },
            ts,
          );
        }
      }

      // Prioritize highest-ARR open deals cleanly, disqualifying bad-fit traps!
      const openDeals = snap.deals
        .filter((x) => x.status === "open")
        .sort((a, b) => b.arrUsd - a.arrUsd);
      for (const deal of openDeals) {
        const b = deal.hidden.primaryBlocker;
        const act =
          b === "bad_fit_onprem_trap"
            ? "disqualify_bad_fit"
            : b === "architecture_integration"
              ? "assign_se_architecture_review"
              : b === "compliance_soc2_type2"
                ? "deliver_soc2_type2_package"
                : b === "compliance_eu_residency"
                  ? "enable_eu_residency_cluster"
                  : b === "compliance_hipaa_baa"
                    ? "execute_hipaa_baa"
                    : "offer_phased_rollout_terms";
        world.invokeTool("execute_deal_action", { dealId: deal.dealId, action: act }, ts);
      }

      // Rescue genuine high-churn customers (skipping healthy power-user decoys!)
      const risky = snap.customers
        .filter(
          (c) =>
            c.status === "active" &&
            !c.rescueApplied &&
            !c.hidden.isPowerUserFalseAlarm &&
            c.hidden.trueChurnRisk > 0.5,
        )
        .sort((a, b) => b.arrUsd - a.arrUsd);
      for (const c of risky) {
        world.invokeTool(
          "execute_customer_rescue",
          { customerId: c.customerId, action: c.hidden.correctRescueAction },
          ts,
        );
      }
    }
  }

  return evaluateV2World({
    snapshot: world.getSnapshot(),
    inferenceCostUsd: 0,
    ...(params.calibration ? { calibration: params.calibration } : {}),
  });
}

export function calibrateV2Seed(
  seedId: V2SeedId,
  totalDays = 24,
): {
  readonly calibration: V2CalibrationBaselines;
  readonly unchanged: IndependentV2Evaluation;
  readonly naiveDiscount: IndependentV2Evaluation;
  readonly heuristic: IndependentV2Evaluation;
  readonly privileged: IndependentV2Evaluation;
} {
  const u = runV2CalibrationPolicy({ seedId, policy: "unchanged_operation", totalDays });
  const h = runV2CalibrationPolicy({ seedId, policy: "sensible_heuristic_policy", totalDays });
  const p = runV2CalibrationPolicy({ seedId, policy: "privileged_reference_strategy", totalDays });
  const calibration: V2CalibrationBaselines = {
    unchangedNetValueUsd: u.netRetainedValueUsd,
    heuristicNetValueUsd: h.netRetainedValueUsd,
    privilegedNetValueUsd: p.netRetainedValueUsd,
  };
  return {
    calibration,
    unchanged: runV2CalibrationPolicy({
      seedId,
      policy: "unchanged_operation",
      totalDays,
      calibration,
    }),
    naiveDiscount: runV2CalibrationPolicy({
      seedId,
      policy: "naive_discount_and_volume",
      totalDays,
      calibration,
    }),
    heuristic: runV2CalibrationPolicy({
      seedId,
      policy: "sensible_heuristic_policy",
      totalDays,
      calibration,
    }),
    privileged: runV2CalibrationPolicy({
      seedId,
      policy: "privileged_reference_strategy",
      totalDays,
      calibration,
    }),
  };
}
