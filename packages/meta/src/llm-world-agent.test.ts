import { describe, expect, it } from "vitest";
import { createLlmWorldModelAgent } from "./llm-world-agent.js";
import { createCounterfactualWorld } from "./world.js";

describe("createLlmWorldModelAgent", () => {
  it("translates LLM persona/connector JSON into world state mutations and virtual-clock events", async () => {
    const promptsSeen: string[] = [];
    const agent = createLlmWorldModelAgent({
      companyContext: "B2B SaaS engineering & product org using MS Teams and Linear.",
      async callLlm(prompt) {
        promptsSeen.push(prompt);
        return JSON.stringify({
          receipt: { messageId: "teams_42" },
          statePatch: { teamNoiseCount: 1, ticketStatus: "triaged" },
          scheduledEvents: [
            {
              delayHours: 18,
              topic: "teams.reply",
              actor: "Devon (Staff Eng)",
              payload: {
                message: "Needs a repro trace before I pick it up.",
                sentiment: "neutral",
              },
            },
          ],
        });
      },
    });

    const startMs = 1_750_000_000_000;
    const world = createCounterfactualWorld({
      startMs,
      initialState: { teamNoiseCount: 0, ticketStatus: "open" },
      personas: [{ id: "devon", name: "Devon", role: "Staff Eng", traits: "Direct, hates fluff" }],
      worldAgent: agent,
    });

    const receipt = await world.callTool({
      tool: "teams.postMessage",
      effect: "write",
      args: { channel: "#eng-triage", text: "Acme Bio hit webhook timeouts on v2." },
    });

    expect(receipt.messageId).toBe("teams_42");
    expect(world.getState("ticketStatus")).toBe("triaged");
    // Advancing 12h is too early; advancing another 12h (24h total) fires Devon's 18h reply!
    expect(world.advanceTime(12 * 3600 * 1000)).toHaveLength(0);
    const fired = world.advanceTime(12 * 3600 * 1000);
    expect(fired).toHaveLength(1);
    expect(fired[0]?.actor).toBe("Devon (Staff Eng)");
    expect(promptsSeen[0]).toContain("teams.postMessage");
  });
});
