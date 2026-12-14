import { createInitialWorkbenchState } from "@horizon/core";
import { describe, expect, it } from "vitest";
import {
  FALLBACK_PROVIDERS,
  SETUP_STEPS,
  applyOrgSetup,
  canAdvance,
  crewsInPool,
  decodeInvite,
  hostChecks,
  inviteReducer,
  joinErrorCopy,
  joinMember,
  missingConfigFields,
  modelRows,
  parseTeams,
  reconcileUserId,
  validateOrg,
} from "./setupFlow";

const org = { orgName: "Acme Corp", adminName: "Ada", teams: ["Sales"], loadSamples: false };

function token(payload: object): string {
  const b64 = btoa(JSON.stringify(payload))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
  return `${b64}.sig`;
}

describe("setup flow", () => {
  it("parses a comma-separated team list", () => {
    expect(parseTeams(" Engineering, Product,,Sales , Engineering")).toEqual([
      "Engineering",
      "Product",
      "Sales",
    ]);
  });

  it("validates org creation", () => {
    expect(validateOrg(org)).toEqual({});
    expect(validateOrg({ ...org, orgName: "", adminName: " ", teams: [] })).toEqual({
      orgName: "Add your organization's name.",
      adminName: "Add your name.",
      teams: "Add at least one team.",
    });
  });

  it("checks a sandbox manifest's required and typed fields", () => {
    const http = FALLBACK_PROVIDERS.find((p) => p.id === "http-microvm");
    expect(FALLBACK_PROVIDERS.map((p) => p.id)).toEqual([
      "local-container",
      "e2b",
      "daytona",
      "http-microvm",
      "remote-runner",
    ]);
    expect(http && missingConfigFields(http, {})).toEqual(["endpoint", "token"]);
    expect(http && missingConfigFields(http, { endpoint: "not a url", token: "t" })).toEqual([
      "endpoint",
    ]);
    expect(
      http && missingConfigFields(http, { endpoint: "https://vm.acme.dev", token: "t" }),
    ).toEqual([]);
  });

  it("derives one row per model provider from the doctor report", () => {
    const doctor = {
      nodeVersion: "22",
      nodeOk: true,
      sandbox: null,
      ollamaReachable: true,
      ollamaModels: ["llama3.2", "qwen3"],
      proxyActive: true,
      clis: [
        {
          id: "anthropic" as const,
          binary: "claude" as const,
          installed: true,
          authenticated: true,
          loginCommand: "claude auth login",
        },
        {
          id: "openai" as const,
          binary: "codex" as const,
          installed: true,
          authenticated: false,
          loginCommand: "codex login",
        },
        {
          id: "gemini" as const,
          binary: "gemini" as const,
          installed: false,
          authenticated: false,
          loginCommand: "gemini auth login",
        },
      ],
    };
    const rows = modelRows(doctor, "live", new Set());
    expect(rows.map((r) => [r.id, r.state, r.detail])).toEqual([
      ["anthropic", "ready", null],
      ["openai", "signed_out", "Not signed in"],
      ["gemini", "missing", "CLI not installed"],
      ["ollama", "ready", "2 local models"],
      ["openrouter", "missing", "API key"],
    ]);
    expect(modelRows(doctor, "live", new Set(["openai"] as const))[1]?.state).toBe("ready");
    expect(modelRows({ ...doctor, ollamaReachable: false }, "live", new Set())[3]).toMatchObject({
      state: "missing",
      detail: "Not running",
    });
    expect(modelRows(null, "probing", new Set()).every((r) => r.state === "checking")).toBe(true);
    expect(modelRows(null, "live", new Set()).every((r) => r.state === "checking")).toBe(true);
    expect(modelRows(null, "offline", new Set()).every((r) => r.state === "unknown")).toBe(true);
  });

  it("runs five steps, organization first, and never gates on a tunnel", () => {
    expect(SETUP_STEPS.map((x) => x.id)).toEqual(["org", "sandbox", "models", "access", "crew"]);
    expect(canAdvance("org", org, "probing", false)).toBe(false);
    expect(canAdvance("org", { ...org, orgName: " " }, "live", false)).toBe(false);
    expect(canAdvance("org", org, "live", false)).toBe(true);
    expect(canAdvance("org", { ...org, orgName: "" }, "live", true)).toBe(true);
    expect(canAdvance("sandbox", org, "offline", false)).toBe(true);
    expect(canAdvance("models", org, "live", true)).toBe(true);
    expect(canAdvance("access", org, "live", true)).toBe(true);
  });

  it("applies org setup, starting clean unless samples are requested", () => {
    const state = createInitialWorkbenchState();
    const clean = applyOrgSetup(state, org);
    expect(clean.orgName).toBe("Acme Corp");
    expect(clean.crews).toEqual([]);
    expect(clean.inbox).toEqual([]);
    expect(clean.orgMembers.map((m) => m.name)).toEqual(["Ada"]);
    const samples = applyOrgSetup(state, { ...org, loadSamples: true });
    expect(samples.crews.length).toBe(state.crews.length);
    expect(samples.orgMembers[0]?.name).toBe("Ada");
  });

  it("derives host checks from the doctor report", () => {
    expect(hostChecks(null, "probing").every((c) => c.state === "running")).toBe(true);
    const doctor = {
      nodeVersion: "22.4.0",
      nodeOk: true,
      sandbox: { kind: "apple-container", binary: "container" },
      ollamaReachable: false,
      ollamaModels: [],
      proxyActive: true,
      clis: [],
    };
    expect(hostChecks(doctor, "live").every((c) => c.state === "ok")).toBe(true);
    expect(
      hostChecks({ ...doctor, sandbox: null }, "live").find((c) => c.id === "sandbox")?.state,
    ).toBe("failed");
    expect(hostChecks(null, "offline").every((c) => c.state === "failed")).toBe(true);
  });

  it("moves an invite through creating, ready, and error", () => {
    let state = inviteReducer({ kind: "idle" }, { type: "create" });
    expect(state.kind).toBe("creating");
    state = inviteReducer(state, {
      type: "created",
      invite: { token: "t", joinPath: "/join/t", expiresAtMs: 1 },
    });
    expect(state.kind === "ready" && state.invite.token).toBe("t");
    state = inviteReducer(state, { type: "failed", error: "offline" });
    expect(state.kind === "error" && state.error).toBe("offline");
    expect(inviteReducer(state, { type: "reset" }).kind).toBe("idle");
  });

  it("reads an invite token's role and expiry, rejecting garbage", () => {
    expect(
      decodeInvite(token({ id: "inv_1", role: "builder", team: "Revenue", expMs: 5 })),
    ).toEqual({
      role: "builder",
      team: "Revenue",
      expMs: 5,
    });
    expect(decodeInvite("not-a-token")).toBeNull();
    expect(decodeInvite(token({ role: "owner" }))).toBeNull();
  });

  it("explains join failures in plain English", () => {
    expect(joinErrorCopy("invite_used")).toMatch(/already used/);
    expect(joinErrorCopy("invite_expired")).toMatch(/expired/);
    expect(joinErrorCopy("invalid_invite")).toMatch(/isn't valid/);
    expect(joinErrorCopy("offline")).toMatch(/reach/);
  });

  it("adds the joined teammate with private personal tools", () => {
    const state = createInitialWorkbenchState();
    const next = joinMember(
      state,
      { userId: "usr_9", name: "Ada", role: "builder", team: "Revenue" },
      ["Gmail"],
    );
    const ada = next.orgMembers.at(-1);
    expect(ada?.id).toBe("usr_9");
    expect(ada?.role).toBe("Crew Builder");
    expect(ada?.personalConnectors).toEqual(["Gmail"]);
    expect(
      joinMember(next, { userId: "usr_9", name: "Ada", role: "builder", team: "Revenue" }, []),
    ).toBe(next);
  });
});

describe("onboarding routes", () => {
  it("round-trips #setup and #join/<token> hashes", async () => {
    const { hashForRoute, routeFromHash } = await import("../../shell/route");
    expect(routeFromHash("#setup")).toEqual({ kind: "setup" });
    expect(routeFromHash("#join/abc.def")).toEqual({ kind: "join", token: "abc.def" });
    expect(routeFromHash("#nothing")).toBeNull();
    expect(hashForRoute({ kind: "join", token: "a.b" })).toBe("#join/a.b");
    expect(hashForRoute({ kind: "home" })).toBe("");
  });

  it("keeps the active user only while they are still an org member", () => {
    const state = createInitialWorkbenchState();
    const first = state.orgMembers[0]?.id;
    expect(reconcileUserId(state.orgMembers, first ?? "")).toBe(first);
    expect(reconcileUserId(state.orgMembers, "usr-gone")).toBe(first);
    expect(reconcileUserId([], "usr-gone")).toBe("usr-gone");
  });

  it("counts pool slots from the crews actually assigned to it", () => {
    const state = createInitialWorkbenchState();
    const pool = state.sandboxPools[0];
    const assigned = state.crews.filter((c) => c.sandboxPoolId === pool?.id).length;
    expect(pool && crewsInPool(state.crews, pool.id).length).toBe(assigned);
    expect(pool && crewsInPool([], pool.id).length).toBe(0);
  });
});
