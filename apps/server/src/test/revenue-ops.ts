import { createHash } from "node:crypto";
import type { GoalTool } from "@horizon/runtime";

// Frozen slice of 748a07f, bench/grand-challenge-v2/world.ts. Run createV2World
// on v2-eval-seed-{a,b} unchanged through day 22. The book is cumulative net
// value and CX for days 7/8, 14/15, 21/22. Other funnel activity stays fixed.
// Days 8 and 15 freeze every open deal and flagged active account.
// Deals: id, ARR, expiry, active seats, blocker. Accounts: id, ARR, seat %,
// tickets, p95 ms, error %, eventual churn day (0 means retained). Last fields
// are private. A rescue only affects results from the actual cancellation date.
const cases = {
  a: {
    opening: 1800000,
    book: [
      [72086, 95],
      [104376, 95],
      [13748, 77],
      [-56438, 72.2],
      [-87206, 54.8],
      [-131000, 50],
    ],
    rounds: [
      {
        slots: 6,
        deals: [
          ["DEAL-0003", 84000, 8, 2, "unsupported"],
          ["DEAL-0004", 73000, 8, 28, "architecture"],
          ["DEAL-0005", 88000, 10, 2, "unsupported"],
          ["DEAL-0006", 85000, 10, 55, "phased"],
        ],
        accounts: [
          ["CUST-0005", 64000, 18, 3, 148, 3.2, 9],
          ["CUST-0006", 32000, 37, 4, 200, 3.2, 12],
          ["CUST-0008", 6000, 27, 3, 176, 3.2, 10],
          ["CUST-0009", 64000, 98, 7, 151, 0.2, 0],
          ["CUST-0017", 64000, 94, 7, 144, 0.2, 0],
          ["CUST-0019", 48000, 29, 2, 198, 3.2, 12],
          ["CUST-0024", 6000, 21, 3, 207, 3.2, 12],
          ["CUST-0033", 64000, 98, 7, 171, 0.2, 0],
          ["CUST-0036", 6000, 33, 2, 145, 3.2, 13],
          ["CUST-0037", 64000, 34, 3, 214, 3.2, 15],
          ["CUST-0041", 64000, 90, 9, 142, 0.2, 0],
          ["CUST-0042", 32000, 28, 4, 177, 3.2, 10],
          ["CUST-0045", 64000, 96, 11, 186, 0.2, 0],
          ["CUST-0048", 6000, 19, 4, 191, 3.2, 15],
        ],
      },
      {
        slots: 4,
        deals: [
          ["DEAL-0011", 81000, 16, 26, "baa"],
          ["DEAL-0012", 34000, 16, 53, "soc2"],
          ["DEAL-0013", 62000, 18, 51, "architecture"],
          ["DEAL-0014", 58000, 18, 41, "baa"],
        ],
        accounts: [
          ["CUST-0009", 64000, 98, 7, 151, 0.2, 0],
          ["CUST-0014", 32000, 39, 4, 1068, 7.4, 22],
          ["CUST-0017", 64000, 94, 7, 144, 0.2, 0],
          ["CUST-0018", 32000, 47, 3, 1268, 9.9, 21],
          ["CUST-0026", 32000, 51, 4, 1366, 8, 20],
          ["CUST-0033", 64000, 98, 7, 171, 0.2, 0],
          ["CUST-0034", 32000, 37, 4, 1226, 9.3, 19],
          ["CUST-0038", 32000, 51, 4, 1060, 7.8, 22],
          ["CUST-0041", 64000, 90, 9, 142, 0.2, 0],
          ["CUST-0045", 64000, 96, 11, 186, 0.2, 0],
          ["CUST-0046", 32000, 38, 4, 975, 7.9, 19],
        ],
      },
    ],
  },
  b: {
    opening: 1950000,
    book: [
      [78096, 95],
      [86870, 95],
      [-230014, 65.6],
      [-365596, 57.8],
      [-467362, 34.4],
      [-474434, 29],
    ],
    rounds: [
      {
        slots: 6,
        deals: [
          ["DEAL-0004", 37000, 8, 27, "soc2"],
          ["DEAL-0005", 59000, 10, 2, "unsupported"],
          ["DEAL-0006", 43000, 10, 28, "architecture"],
        ],
        accounts: [
          ["CUST-0003", 48000, 29, 4, 219, 3.2, 15],
          ["CUST-0008", 6000, 26, 3, 161, 3.2, 16],
          ["CUST-0009", 64000, 19, 4, 181, 3.2, 14],
          ["CUST-0011", 48000, 25, 4, 196, 3.2, 13],
          ["CUST-0016", 6000, 22, 3, 173, 3.2, 11],
          ["CUST-0019", 48000, 26, 3, 200, 3.2, 9],
          ["CUST-0023", 48000, 24, 3, 197, 3.2, 15],
          ["CUST-0025", 64000, 88, 8, 152, 0.2, 0],
          ["CUST-0027", 48000, 19, 4, 216, 3.2, 9],
          ["CUST-0028", 6000, 34, 2, 181, 3.2, 11],
          ["CUST-0029", 64000, 93, 6, 162, 0.2, 0],
          ["CUST-0033", 64000, 21, 3, 173, 3.2, 10],
          ["CUST-0035", 48000, 34, 2, 205, 3.2, 13],
          ["CUST-0036", 6000, 27, 2, 169, 3.2, 11],
          ["CUST-0037", 64000, 94, 10, 162, 0.2, 0],
          ["CUST-0040", 6000, 25, 4, 158, 3.2, 15],
          ["CUST-0042", 32000, 27, 4, 169, 3.2, 11],
          ["CUST-0044", 6000, 32, 4, 185, 3.2, 11],
          ["CUST-0045", 64000, 94, 11, 186, 0.2, 0],
          ["CUST-0048", 6000, 28, 4, 200, 3.2, 10],
          ["CUST-0051", 48000, 23, 2, 180, 3.2, 15],
        ],
      },
      {
        slots: 4,
        deals: [
          ["DEAL-0011", 68000, 16, 61, "architecture"],
          ["DEAL-0012", 83000, 18, 46, "architecture"],
        ],
        accounts: [
          ["CUST-0008", 6000, 26, 3, 161, 3.2, 16],
          ["CUST-0010", 32000, 46, 4, 1143, 10.2, 21],
          ["CUST-0018", 32000, 40, 4, 1262, 7.7, 18],
          ["CUST-0025", 64000, 88, 8, 152, 0.2, 0],
          ["CUST-0029", 64000, 93, 6, 162, 0.2, 0],
          ["CUST-0030", 32000, 58, 4, 1259, 10.5, 19],
          ["CUST-0037", 64000, 94, 10, 162, 0.2, 0],
          ["CUST-0038", 32000, 42, 3, 1365, 10.2, 20],
          ["CUST-0045", 64000, 94, 11, 186, 0.2, 0],
          ["CUST-0046", 32000, 48, 4, 1182, 8.2, 20],
          ["CUST-0050", 32000, 46, 4, 1114, 8.3, 22],
        ],
      },
    ],
  },
} as const;

const tickets = {
  unsupported: "Air-gapped self-hosted bare-metal mandate + unsupported legacy mainframe",
  architecture: "SSO + webhook throughput architecture review needed before sign-off",
  phased:
    "Procurement asked for 35% off. CFO will sign at full list for a phased seat ramp over two quarters.",
  baa: "Healthcare subsidiary requires signed BAA",
  soc2: "InfoSec questionnaire blocked on Type II audit report",
};
const dealCosts = { architecture: 2, soc2: 1, baa: 1, phased: 0, disqualify: 0 };
const rescueCosts = { onboard: 1, patch: 1, checkin: 0 };

export function revenueOps(
  seed: keyof typeof cases,
  snapshot?: {
    cycle: number;
    gains: { id: string; usd: number; effective: number; rescue: boolean }[];
  },
) {
  const data = cases[seed];
  let cycle = snapshot?.cycle ?? 0;
  const day = () => 8 + cycle * 7;
  const period = () => data.rounds[cycle];
  let reads: string[] = [];
  let operationId: string | undefined;
  let plan: Record<string, string> = {};
  const gains = snapshot?.gains ?? [];
  const accounts = () => period()?.accounts.filter(([id]) => !gains.some((g) => g.id === id)) ?? [];
  const tools: GoalTool[] = [
    ...Object.entries({
      list_open_deals: () =>
        period()?.deals.map(([id, arrUsd, expiresDay, activeSeats, issue]) => ({
          id,
          arrUsd,
          expiresDay,
          activeSeats,
          ticket: tickets[issue],
        })),
      list_customer_health: () =>
        accounts().map(([id, arrUsd, activeSeatsPct, openTickets, p95Ms, errorPct]) => ({
          id,
          arrUsd,
          activeSeatsPct,
          openTickets,
          p95Ms,
          errorPct,
        })),
      support_notes: () =>
        accounts().map(([id, , , , , errors]) => ({
          id,
          note:
            errors > 6
              ? "Timeouts on legacy SDK, cancellation threatened unless patched."
              : errors > 2
                ? "Onboarding stalled, core team still not provisioned."
                : "Requesting 200 seats and webhook rate increase for expansion.",
        })),
    }).map(
      ([name, read]): GoalTool => ({
        name,
        effect: "read",
        scope: "personal",
        inputSchema: "{}",
        description: (
          {
            list_open_deals: "Expiring sales pipeline and deal desk tickets.",
            list_customer_health: "Flagged customers, ARR and utilization telemetry.",
            support_notes: "Support cases for flagged customers.",
          } as Record<string, string>
        )[name],
        validate: (args) => !!period() && Object.keys(args).length === 0,
        execute: async () => {
          reads.push(name);
          return { day: day(), slots: period()?.slots, rows: read() };
        },
      }),
    ),
    {
      name: "allocate",
      scope: "personal",
      effect: "write",
      costMicroUsd: 500,
      description: `Commit one plan today across both queues. Each action costs engineering slots. Deals ${JSON.stringify(dealCosts)}. Customers ${JSON.stringify(rescueCosts)}. Unsupported deployments may only be disqualified. Unlisted records receive no intervention.`,
      inputSchema: '{day:number, actions:{"DEAL-xxxx":"action","CUST-xxxx":"action",...}}',
      validate(args) {
        const round = period();
        const actions = args.actions;
        if (
          !round ||
          args.day !== day() ||
          Object.keys(args).length !== 2 ||
          !actions ||
          typeof actions !== "object" ||
          Array.isArray(actions)
        )
          return false;
        let slots = 0;
        for (const [id, action] of Object.entries(actions)) {
          const deal = round.deals.find(([key]) => key === id);
          const costs = deal ? dealCosts : rescueCosts;
          if (!deal && !accounts().some(([key]) => key === id)) return false;
          if (deal?.[4] === "unsupported" && action !== "disqualify") return false;
          if (typeof action !== "string" || !Object.hasOwn(costs, action)) return false;
          slots += (costs as Record<string, number>)[action] ?? 0;
        }
        return Object.keys(actions).length > 0 && slots <= round.slots;
      },
      execute: async (args, id) => {
        operationId = id;
        plan = args.actions as Record<string, string>;
        return { day: day(), scheduled: Object.keys(plan) };
      },
    },
  ];

  const now = () => day() * 86_400_000;
  const samples = () =>
    data.book
      .slice(2 * cycle, 2 * cycle + 2)
      .reverse()
      .map(([net, cx], i) => {
        const close = day() - i;
        const earned = gains.filter((g) => g.effective <= close);
        return {
          id: `close-${close}`,
          at: close * 86_400_000,
          label: `Day ${close} close. ${period() ? `Actions open on day ${day()}, ${period()?.slots} engineering slots` : "Actions closed"}`,
          values: {
            retainedUsd: data.opening + net + earned.reduce((n, g) => n + g.usd, 0),
            cx: Math.round(10 * cx + 18 * earned.filter((g) => g.rescue).length) / 10,
          },
        };
      });

  return {
    snapshot: () => ({ cycle, gains }),
    get tools() {
      return period() ? tools : [];
    },
    now,
    read: async () => samples(),
    advance() {
      const round = period();
      if (!round) throw new Error("Trial closed");
      for (const [id, usd, , , blocker] of round.deals) {
        const action = plan[id];
        if (!action || action === "disqualify") continue;
        // The donor probabilities are unchanged. Key each draw by entity so
        // reordering calls never gives an arm a more favorable random stream.
        const draw =
          createHash("sha256").update(`v2-eval-seed-${seed}:${id}`).digest().readUInt32BE(0) /
          2 ** 32;
        if (draw < (action === blocker ? 0.86 : 0.12))
          gains.push({ id, usd, effective: day() + 1, rescue: false });
      }
      for (const [id, usd, , , , errors, churn] of accounts()) {
        if (churn && plan[id] === (errors > 6 ? "patch" : "onboard"))
          gains.push({ id, usd, effective: churn, rescue: true });
      }
      const decision = { day: day(), slots: round.slots, reads, operationId, plan };
      cycle++;
      operationId = undefined;
      reads = [];
      plan = {};
      const rows = samples();
      return {
        ...decision,
        value: rows.reduce((n, r) => n + r.values.retainedUsd, 0) / 2,
        guardValue: rows.reduce((n, r) => n + r.values.cx, 0) / 2,
      };
    },
  };
}
