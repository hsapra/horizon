import { describe, expect, it, vi } from "vitest";
import { createLlmPerToolMock, createLlmWorldScheduler } from "./llm-world-agent.js";
import { createCounterfactualWorld } from "./world.js";

describe("replay tool and scheduler adapters", () => {
  it("applies the write immediately and schedules the persona reply on the virtual clock", async () => {
    const companyContext = "B2B SaaS engineering team";
    const write = vi.fn(async (_prompt: string) =>
      JSON.stringify({
        receipt: { messageId: "teams_42" },
        statePatch: { ticketStatus: "triaged" },
      }),
    );
    const schedule = vi.fn(async (_prompt: string) =>
      JSON.stringify({
        scheduled: [
          {
            delayHours: 18,
            topic: "teams.reply",
            actor: "Devon (Staff Eng)",
            payload: { message: "Needs a repro trace." },
          },
        ],
      }),
    );
    const world = createCounterfactualWorld({
      startMs: 1_750_000_000_000,
      initialState: { ticketStatus: "open" },
      personas: [{ id: "devon", name: "Devon", role: "Staff Eng", traits: "Direct" }],
      toolMock: createLlmPerToolMock({ companyContext, callLlm: write }),
      worldScheduler: createLlmWorldScheduler({ companyContext, callLlm: schedule }),
    });

    const receipt = await world.callTool({
      tool: "teams.postMessage",
      effect: "write",
      args: { channel: "#eng-triage", text: "Acme Bio hit webhook timeouts on v2." },
    });

    expect(write).toHaveBeenCalledWith(expect.stringContaining("teams.postMessage"));
    expect(receipt.messageId).toBe("teams_42");
    expect(world.getState("ticketStatus")).toBe("triaged");
    expect(schedule).toHaveBeenCalledWith(expect.stringContaining('"ticketStatus":"triaged"'));
    expect(world.advanceTime(12 * 3600 * 1000)).toHaveLength(0);
    const fired = world.advanceTime(12 * 3600 * 1000);
    expect(fired).toHaveLength(1);
    expect(fired[0]?.actor).toBe("Devon (Staff Eng)");
  });
});
