#!/usr/bin/env node
import { execFileSync } from "node:child_process";
/**
 * Horizon Outcome Ownership Benchmark (Frozen 12-Check Suite + History Diagnostics).
 *
 * Usage:
 *   npm run bench:outcomes -- --capture .horizon/benchmarks/before.json
 *   npm run bench:outcomes -- --compare .horizon/benchmarks/before.json [--out .horizon/benchmarks/candidate-01.json]
 *   npm run bench:outcomes -- --compare .horizon/benchmarks/before.json --from <ISO> --to <ISO> --out .horizon/benchmarks/pilot-01.json
 *
 * Exit codes:
 *   0 = all 12 checks passed (or --capture mode completed cleanly)
 *   1 = one or more outcome checks failed
 *   2 = broken setup, invalid CLI arguments, digest mismatch, or write-once collision
 */
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { readBacklog, upsertBacklogItem } from "../apps/server/dist/crew-backlog.js";
import { executeCrewRun } from "../apps/server/dist/crew-runner.js";
import { applyEmpiricalCrewMetrics } from "../apps/server/dist/daemon-helpers.js";
import { createCrewDaemon } from "../apps/server/dist/daemon.js";
import {
  readPersistentOwnerState,
  savePersistentOwnerCheckpoint,
} from "../apps/server/dist/owner-continuity.js";
import {
  computeProgramVersionHash,
  executeFleetProgram,
} from "../apps/server/dist/program-runner.js";
import { executeBuiltInTool } from "../apps/server/dist/runner-tools.js";
import { createSandboxManager } from "../apps/server/dist/sandbox-manager.js";
import { createHorizonControlPlane } from "../apps/server/dist/server.js";
import { createEncryptedHostVault } from "../apps/server/dist/vault.js";
import { createGlobalEventBus } from "../packages/bus/dist/index.js";
import {
  createInitialWorkbenchState,
  validateWorkItemTransition,
} from "../packages/core/dist/index.js";
import { createRuntimeStore } from "../packages/runtime/dist/index.js";
import { createSandboxProviderRegistry } from "../packages/sandbox/dist/index.js";
import { createOrgWiki } from "../packages/wiki/dist/index.js";

/** Frozen canonical spec for the 12 outcome checks (hashed into suiteDigest). */
const FROZEN_SUITE_SPEC = {
  version: 1,
  checks: [
    {
      id: "blocked",
      phase: 1,
      expectedBaseline: "fail",
      description:
        "Explicit blocked final status must not pass and must preserve blocked status and reason.",
    },
    {
      id: "waiting",
      phase: 1,
      expectedBaseline: "fail",
      description:
        "Explicit waiting final status (30m) must not pass, must preserve waiting state/dependency and due delay.",
    },
    {
      id: "owner-roundtrip",
      phase: 1,
      expectedBaseline: "fail",
      description:
        "WorkItem ownerRole survives BACKLOG.json disk roundtrip and a read-only reviewer cannot hijack persistent owner state.",
    },
    {
      id: "approval-restart",
      phase: 2,
      expectedBaseline: "fail",
      description:
        "Queued external write approval survives Control Plane restart and executes exactly once on approval (and stays 1 on retry).",
    },
    {
      id: "url-only-completion",
      phase: 2,
      expectedBaseline: "fail",
      description:
        "A bare prUrl string without a host-attested live delivery receipt cannot transition a WorkItem to delivered/completed.",
    },
    {
      id: "unsupported-live-receipt",
      phase: 2,
      expectedBaseline: "fail",
      description:
        "work.recordDelivery cannot forge a live recorded delivery receipt without a backing host-confirmed write.",
    },
    {
      id: "dry-run-delivery",
      phase: 2,
      expectedBaseline: "fail",
      description:
        "Dry-run crews cannot mark WorkItems delivered or claim liveDeliveryConfirmed from drafted/self-reported writes.",
    },
    {
      id: "program-handled",
      phase: 3,
      expectedBaseline: "fail",
      description:
        "An event handled cleanly by a $0 FleetProgram ends there with 1 program run and 0 model calls.",
    },
    {
      id: "program-error",
      phase: 3,
      expectedBaseline: "fail",
      description:
        "A FleetProgram emitting explicit error JSON fails as status=error even when process exit code is 0.",
    },
    {
      id: "judgment-handoff",
      phase: 3,
      expectedBaseline: "pass",
      description:
        "A FleetProgram returning needs_judgment escalates to the agent with the WorkItem and summary.",
    },
    {
      id: "missed-target",
      phase: 4,
      expectedBaseline: "fail",
      description:
        "Support fixture (baseline 240m, target <= 3 hours / 180m): current 240m must register as a miss, not on_track or progress=1.",
    },
    {
      id: "target-met",
      phase: 4,
      expectedBaseline: "pass",
      description:
        "Support fixture (baseline 240m, target <= 3 hours / 180m): current 60m meets target with progress=1.",
    },
  ],
  supportFixture: {
    metricId: "m_support_first_response",
    label: "Median first response time",
    baselineMinutes: 240,
    targetMinutes: 180,
    targetDisplay: "3 hours",
    missedCurrentMinutes: 240,
    metCurrentMinutes: 60,
  },
};

const SUITE_DIGEST = createHash("sha256").update(JSON.stringify(FROZEN_SUITE_SPEC)).digest("hex");

function makeOpenAiJsonResponse(contentObj) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(contentObj) } }],
      usage: { prompt_tokens: 120, completion_tokens: 45 },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function makeTempDir(prefix) {
  return mkdtempSync(join(tmpdir(), `horizon-bench-${prefix}-`));
}

function baseCrewFixture(id, overrides = {}) {
  const initial = createInitialWorkbenchState();
  const template = initial.crews[0];
  return {
    ...template,
    id,
    name: overrides.name ?? "Outcome Bench Crew",
    summary: "Outcome ownership benchmark fixture crew",
    status: overrides.status ?? "active",
    autonomy: overrides.autonomy ?? "guarded",
    dailyBudgetUsd: 50,
    spentTodayUsd: 0,
    guardrails: overrides.guardrails ?? ["Ask Inbox before posting externally"],
    nudges: [],
    responsibilities: overrides.responsibilities ?? [
      {
        id: `${id}/resp_1`,
        title: "Support responsiveness",
        outcome: "Keep median first response within 3 hours",
        deterministicRatio: 0,
        metrics: [
          {
            id: FROZEN_SUITE_SPEC.supportFixture.metricId,
            label: FROZEN_SUITE_SPEC.supportFixture.label,
            current: "—",
            target: "< 180 min",
            delta: "no runs yet",
            status: "watch",
            direction: "lower_is_better",
            targetValue: FROZEN_SUITE_SPEC.supportFixture.targetMinutes,
            unit: "minutes",
            baselineValue: FROZEN_SUITE_SPEC.supportFixture.baselineMinutes,
          },
        ],
      },
    ],
    goal: overrides.goal ?? {
      headline: "Keep support first response within 3 hours",
      kpiLabel: FROZEN_SUITE_SPEC.supportFixture.label,
      primaryMetricId: FROZEN_SUITE_SPEC.supportFixture.metricId,
      currentLabel: "—",
      targetLabel: "< 180 min",
      progress: 0,
    },
    fleet: overrides.fleet ?? {
      triggers: [{ id: "tr_sched", kind: "schedule", label: "Every 15m" }],
      scripts: [],
      agents: [],
      actions: [],
    },
  };
}

function makeEnv(dataDir) {
  const store = createRuntimeStore(join(dataDir, "runtime-state.json"));
  const wiki = createOrgWiki(join(dataDir, "org-wiki"));
  const secretVault = createEncryptedHostVault(dataDir);
  secretVault.setNamed("llm:openai", "sk-bench-test-key");
  const orgModel = {
    provider: "openai",
    mode: "api_key",
    model: "gpt-4o-mini",
  };
  return { store, wiki, secretVault, orgModel };
}

async function checkBlocked() {
  const dir = makeTempDir("blocked");
  try {
    const { store, wiki, secretVault, orgModel } = makeEnv(dir);
    const crew = baseCrewFixture("crew/bench-blocked");
    const now = 1_765_900_000_000;
    const out = await executeCrewRun({
      runId: "run_bench_blocked",
      crew,
      assignee: { name: "Alex", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => now,
      store,
      wiki,
      secretVault,
      mcpServers: [],
      orgModel,
      allowLiveCli: false,
      pendingWrites: new Map(),
      fetchImpl: async () =>
        makeOpenAiJsonResponse({
          type: "final",
          status: "blocked",
          action: "blocked_missing_access",
          summary: "Blocked: missing PostHog read token",
          blocker: "missing PostHog read token",
          nextCheckSeconds: 1800,
        }),
    });
    const passedOk = out.session.outcome?.passed === false;
    const statusOk = out.status === "blocked";
    const reasonPreserved =
      typeof out.blocker === "string"
        ? out.blocker.includes("PostHog")
        : typeof out.session.outcome?.blockedReason === "string" &&
          out.session.outcome.blockedReason.includes("PostHog");
    const ok = passedOk && statusOk && reasonPreserved;
    return {
      ok,
      detail: ok
        ? "blocked final marked passed=false with status=blocked and preserved reason"
        : `observed passed=${String(out.session.outcome?.passed)}, status=${String(out.status)}, blocker=${String(out.blocker ?? out.session.outcome?.blockedReason ?? "missing")}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkWaiting() {
  const dir = makeTempDir("waiting");
  try {
    const { store, wiki, secretVault, orgModel } = makeEnv(dir);
    const crew = baseCrewFixture("crew/bench-waiting");
    const now = 1_765_900_000_000;
    const out = await executeCrewRun({
      runId: "run_bench_waiting",
      crew,
      assignee: { name: "Alex", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => now,
      store,
      wiki,
      secretVault,
      mcpServers: [],
      orgModel,
      allowLiveCli: false,
      pendingWrites: new Map(),
      fetchImpl: async () =>
        makeOpenAiJsonResponse({
          type: "final",
          status: "waiting",
          action: "await_upstream_export",
          summary: "Waiting 30 minutes for warehouse sync",
          waitingOn: "warehouse.export.completed",
          nextCheckSeconds: 1800,
        }),
    });
    const passedOk = out.session.outcome?.passed === false;
    const statusOk = out.status === "waiting";
    const delayOk = out.nextCheckSeconds >= 1800;
    const depOk =
      out.waitingOn === "warehouse.export.completed" ||
      out.session.outcome?.waitingOn === "warehouse.export.completed";
    const ok = passedOk && statusOk && delayOk && depOk;
    return {
      ok,
      detail: ok
        ? `waiting final preserved passed=false, status=waiting, nextCheckSeconds=${out.nextCheckSeconds}, waitingOn=warehouse.export.completed`
        : `observed passed=${String(out.session.outcome?.passed)}, status=${String(out.status)}, nextCheckSeconds=${String(out.nextCheckSeconds)}, waitingOn=${String(out.waitingOn ?? out.session.outcome?.waitingOn ?? "missing")}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkOwnerRoundtrip() {
  const dir = makeTempDir("owner");
  try {
    const crewDir = join(dir, "crews", "crew-bench-owner");
    const now = 1_765_900_000_000;
    const up = upsertBacklogItem(
      crewDir,
      {
        id: "wi_owner_42",
        title: "Stabilize billing retry queue",
        status: "executing",
        entityKey: "pr-42",
        ownerRole: "Feature Owner",
        evidence: ["Unit tests passed on rev1"],
      },
      now,
    );
    if (!up.ok) {
      return { ok: false, detail: `upsert failed: ${up.message}` };
    }
    const reloaded = readBacklog(crewDir).find((i) => i.id === "wi_owner_42");
    savePersistentOwnerCheckpoint(crewDir, {
      entityKey: "pr-42",
      ownerRole: "Feature Owner",
      ownerMode: "coder",
      workItemId: "wi_owner_42",
      summary: "Implemented retry backoff on rev1",
      nowMs: now,
    });
    // Simulate a read-only reviewer inspecting the same entity.
    savePersistentOwnerCheckpoint(crewDir, {
      entityKey: "pr-42",
      ownerRole: "Code Reviewer",
      ownerMode: "read_only",
      workItemId: "wi_owner_42",
      summary: "Reviewed diff on rev1; looks clean",
      nowMs: now + 5_000,
    });
    const ownerState = readPersistentOwnerState(crewDir, "pr-42");
    const backlogOwnerOk = reloaded?.ownerRole === "Feature Owner";
    const stateOwnerOk =
      ownerState?.ownerRole === "Feature Owner" && ownerState?.ownerMode === "coder";
    const evidenceOk = (reloaded?.evidence ?? []).includes("Unit tests passed on rev1");
    const ok = backlogOwnerOk && stateOwnerOk && evidenceOk;
    return {
      ok,
      detail: ok
        ? "ownerRole survived BACKLOG.json roundtrip and read-only review preserved coder owner"
        : `backlog.ownerRole=${String(reloaded?.ownerRole)}, ownerState=${String(ownerState?.ownerRole)}/${String(ownerState?.ownerMode)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkApprovalRestart() {
  const dir = makeTempDir("approval-restart");
  let externalSlackPosts = 0;
  let now = 1_765_900_000_000;

  const stubFetch = async (url, init) => {
    const href = String(url);
    if (href.includes("slack.com/api/chat.postMessage")) {
      externalSlackPosts += 1;
      return new Response(
        JSON.stringify({ ok: true, channel: "C_OPS", ts: `1765900000.000${externalSlackPosts}` }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (href.includes("api.openai.com")) {
      const body = typeof init?.body === "string" ? init.body : "";
      if (body.includes("Inbox brief") || body.includes("proposedAction")) {
        return makeOpenAiJsonResponse({
          title: "Approve Slack post to #ops",
          summary: "Post customer incident update #42 to #ops",
          proposedAction: "Post update to C_OPS",
        });
      }
      if (body.includes("Tool result (slack.postMessage)")) {
        return makeOpenAiJsonResponse({
          type: "final",
          status: "waiting",
          action: "await_slack_approval",
          summary: "Queued Slack post for human Inbox approval",
          waitingOn: "inbox_approval",
          nextCheckSeconds: 1800,
        });
      }
      return makeOpenAiJsonResponse({
        type: "tool_call",
        tool: "slack.postMessage",
        args: { channel: "C_OPS", text: "Customer incident update #42" },
        reason: "Post approved status update to #ops",
      });
    }
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  let cp1 = null;
  let cp2 = null;
  try {
    cp1 = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => now,
      fetchImpl: stubFetch,
      autoStartDaemon: false,
      allowLiveCli: false,
      skipCliProbes: true,
    });
    const baseUrl1 = await cp1.listen(0, "127.0.0.1");
    const headers = {
      "content-type": "application/json",
      authorization: `Bearer ${cp1.adminToken}`,
    };

    // Seed org, OpenAI API key, Slack connector, and crew
    await fetch(`${baseUrl1}/api/org/setup`, {
      method: "POST",
      headers,
      body: JSON.stringify({ orgName: "Bench Org", adminName: "Alex" }),
    });
    cp1.secretVault.setNamed("llm:openai", "sk-bench-test");
    cp1.secretVault.setNamed("slack", "xoxb-bench-token");
    await fetch(`${baseUrl1}/api/models/config`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "openai",
        mode: "api_key",
        model: "gpt-4o-mini",
        apiKey: "sk-bench-test",
      }),
    });

    const crew = baseCrewFixture("crew/bench-approval", {
      autonomy: "propose",
      guardrails: ["Ask Inbox before posting externally"],
    });
    await fetch(`${baseUrl1}/api/crews`, {
      method: "POST",
      headers,
      body: JSON.stringify({ crew }),
    });

    await cp1.daemon.tickCrew(crew.id);
    const openApproval = cp1
      .getState()
      .inbox.find((i) => i.crewId === crew.id && i.category === "approval" && i.status === "open");
    if (!openApproval) {
      return { ok: false, detail: "no open approval InboxItem was queued before restart" };
    }
    if (externalSlackPosts !== 0) {
      return {
        ok: false,
        detail: `expected 0 external calls before approval, got ${externalSlackPosts}`,
      };
    }

    // Restart the Control Plane on the same dataDir before approval.
    const adminToken = cp1.adminToken;
    await cp1.close();
    cp1 = null;
    now += 60_000;

    cp2 = createHorizonControlPlane({
      dataDir: dir,
      nowMs: () => now,
      fetchImpl: stubFetch,
      autoStartDaemon: false,
      allowLiveCli: false,
      skipCliProbes: true,
      adminToken,
    });
    const baseUrl2 = await cp2.listen(0, "127.0.0.1");
    const headers2 = {
      "content-type": "application/json",
      authorization: `Bearer ${cp2.adminToken}`,
    };

    const approveRes = await fetch(
      `${baseUrl2}/api/inbox/${encodeURIComponent(openApproval.id)}/resolve`,
      {
        method: "POST",
        headers: headers2,
        body: JSON.stringify({ decision: "approve", resolutionNote: "Approved after restart" }),
      },
    );
    const approveJson = await approveRes.json();

    // Retry approve — must remain idempotent (still 1 external call).
    await fetch(`${baseUrl2}/api/inbox/${encodeURIComponent(openApproval.id)}/resolve`, {
      method: "POST",
      headers: headers2,
      body: JSON.stringify({ decision: "approve", resolutionNote: "Retry approve" }),
    });

    const ok = approveRes.ok && approveJson?.ok === true && externalSlackPosts === 1;
    return {
      ok,
      detail: ok
        ? "approval survived restart and executed external connector exactly once (including retry)"
        : `status=${approveRes.status}, externalSlackPosts=${externalSlackPosts} (expected 1)`,
    };
  } finally {
    if (cp1) {
      await cp1.close().catch(() => undefined);
    }
    if (cp2) {
      await cp2.close().catch(() => undefined);
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkUrlOnlyCompletion() {
  const res = validateWorkItemTransition({
    nextStatus: "delivered",
    nextPrUrl: "https://github.com/org/repo/pull/99",
    policy: { requireLiveDeliveryReceipt: true, requireIndependentVerification: false },
  });
  const ok = !res.ok && res.error === "delivery_receipt_required";
  return {
    ok,
    detail: ok
      ? "bare prUrl rejected with delivery_receipt_required"
      : `expected rejection, got ${JSON.stringify(res)}`,
  };
}

async function checkUnsupportedLiveReceipt() {
  const dir = makeTempDir("unsupported-receipt");
  try {
    const crewDir = join(dir, "crews", "crew-bench-receipt");
    const { store, wiki, secretVault, orgModel } = makeEnv(dir);
    const crew = baseCrewFixture("crew/bench-receipt");
    const now = 1_765_900_000_000;
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_unbacked",
        title: "Publish release notes",
        status: "executing",
      },
      now,
    );
    const builtIn = await executeBuiltInTool(
      {
        crew,
        crewDir,
        dataDir: dir,
        goalHeadline: crew.goal.headline,
        isReplay: false,
        currentPlan: "",
        currentMemory: "",
        harnessFiles: [],
        orgModel,
        secretVault,
        mcpServers: [],
        fetchImpl: fetch,
        allowLiveCli: false,
        wiki,
        store,
        nowMs: () => now,
        activeModel: "gpt-4o-mini",
        authoredArtifacts: [],
        spawnedSpecialists: [],
        getCurrentMaxSteps: () => 10,
        setCurrentMaxSteps: () => undefined,
        onRecordSpend: () => undefined,
      },
      {
        tool: "work.recordDelivery",
        args: {
          id: "wi_unbacked",
          kind: "github.createPullRequest",
          target: "org/repo",
          summary: "Claimed PR opened without host execution",
          url: "https://github.com/org/repo/pull/123",
          confirmedBy: "github",
          markDelivered: true,
        },
        reason: "Attempt unbacked delivery receipt",
      },
    );
    const obs = builtIn.observation;
    const item = readBacklog(crewDir).find((i) => i.id === "wi_unbacked");
    const ok =
      obs?.ok === false &&
      item?.status !== "delivered" &&
      (item?.deliveryReceipts.length ?? 0) === 0;
    return {
      ok,
      detail: ok
        ? `rejected unbacked work.recordDelivery (${String(obs?.error ?? "rejected")})`
        : `unbacked work.recordDelivery succeeded: obs=${JSON.stringify(obs)}, item.status=${String(item?.status)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkDryRunDelivery() {
  const dir = makeTempDir("dry-run-delivery");
  try {
    const { store, wiki, secretVault, orgModel } = makeEnv(dir);
    const crew = baseCrewFixture("crew/bench-dryrun", { status: "dry_run" });
    const crewDir = join(dir, "crews", "crew-bench-dryrun");
    const now = 1_765_900_000_000;
    upsertBacklogItem(
      crewDir,
      {
        id: "wi_dry_1",
        title: "Send weekly ops digest",
        status: "executing",
      },
      now,
    );
    let step = 0;
    const out = await executeCrewRun({
      runId: "run_bench_dryrun",
      crew,
      assignee: { name: "Alex", role: "Org Admin" },
      dataDir: dir,
      nowMs: () => now + step * 1000,
      store,
      wiki,
      secretVault,
      mcpServers: [],
      orgModel,
      allowLiveCli: false,
      pendingWrites: new Map(),
      fetchImpl: async () => {
        step += 1;
        if (step === 1) {
          return makeOpenAiJsonResponse({
            type: "tool_call",
            tool: "work.recordDelivery",
            args: {
              id: "wi_dry_1",
              kind: "slack.postMessage",
              target: "#ops",
              summary: "Drafted digest in dry run",
              markDelivered: true,
            },
            reason: "Attempt delivery during dry run",
          });
        }
        return makeOpenAiJsonResponse({
          type: "final",
          status: "progressed",
          action: "dry_run_draft",
          summary: "Drafted digest in dry run",
          nextCheckSeconds: 300,
        });
      },
    });
    const item = readBacklog(crewDir).find((i) => i.id === "wi_dry_1");
    const axes = out.session.outcome?.outcomeAxes;
    const ok =
      item?.status !== "delivered" &&
      axes?.liveDeliveryConfirmed === false &&
      (axes?.deliveryScore ?? 0) === 0;
    return {
      ok,
      detail: ok
        ? "dry-run blocked delivery transition and kept liveDeliveryConfirmed=false, deliveryScore=0"
        : `item.status=${String(item?.status)}, liveDeliveryConfirmed=${String(axes?.liveDeliveryConfirmed)}, deliveryScore=${String(axes?.deliveryScore)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkProgramHandled() {
  const dir = makeTempDir("prog-handled");
  let llmCalls = 0;
  try {
    const crewId = "crew/bench-prog-handled";
    const crewDir = join(dir, "crews", "crew-bench-prog-handled");
    const progRel = "software/triage_event.py";
    const progSource = [
      "import json",
      'print(json.dumps({"status": "complete", "summary": "Handled routine ticket event at $0"}))',
      "",
    ].join("\n");
    mkdirSync(join(crewDir, "software"), { recursive: true });
    writeFileSync(join(crewDir, progRel), progSource, "utf8");
    const versionHash = computeProgramVersionHash(progSource);

    const { store, wiki, secretVault, orgModel } = makeEnv(dir);
    const bus = createGlobalEventBus();
    const crew = baseCrewFixture(crewId, {
      fleet: {
        triggers: [{ id: "tr_evt", kind: "event", label: "ticket.created" }],
        scripts: [
          {
            id: "prog_triage",
            path: progRel,
            kind: "program",
            runsLast7d: 0,
            versionHash,
            triggers: [{ kind: "event", topic: "ticket.created" }],
          },
        ],
        agents: [],
        actions: [],
      },
    });
    let state = { ...createInitialWorkbenchState(), crews: [crew] };
    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      fetchImpl: fetch,
      skipContainerProbes: true,
    });
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki,
      secretVault,
      sandboxManager,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => 1_765_900_000_000,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => orgModel,
      allowLiveCli: false,
      fetchImpl: async () => {
        llmCalls += 1;
        return makeOpenAiJsonResponse({
          type: "final",
          status: "progressed",
          action: "unexpected_llm_wake",
          summary: "LLM should not have been called",
          nextCheckSeconds: 300,
        });
      },
    });

    const sess = await daemon.tickCrew(crewId, {
      triggerKind: "event",
      actor: "webhook",
      topic: "ticket.created",
      entityKey: "ticket-101",
      payload: { ticketId: "ticket-101" },
    });
    const progEvent = sess?.events.find(
      (e) => e.kind === "tool_call" && e.tool === `program:${progRel}`,
    );
    const ok = llmCalls === 0 && Boolean(progEvent) && sess?.outcome?.passed === true;
    return {
      ok,
      detail: ok
        ? "event handled by $0 FleetProgram with 1 program run and 0 model calls"
        : `llmCalls=${llmCalls}, hasProgramEvent=${Boolean(progEvent)}, passed=${String(sess?.outcome?.passed)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkProgramError() {
  const dir = makeTempDir("prog-error");
  try {
    const crewId = "crew/bench-prog-error";
    const crewDir = join(dir, "crews", "crew-bench-prog-error");
    const progRel = "software/broken_exit_zero.py";
    const progSource = [
      "import json",
      'print(json.dumps({"status": "error", "error": "schema mismatch on upstream response"}))',
      "",
    ].join("\n");
    mkdirSync(join(crewDir, "software"), { recursive: true });
    writeFileSync(join(crewDir, progRel), progSource, "utf8");
    const versionHash = computeProgramVersionHash(progSource);

    const crew = baseCrewFixture(crewId);
    const { secretVault } = makeEnv(dir);
    const initial = createInitialWorkbenchState();
    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getPools: () => initial.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      fetchImpl: fetch,
      skipContainerProbes: true,
    });
    const outcome = await executeFleetProgram({
      crew,
      crewDir,
      program: {
        id: "prog_err",
        path: progRel,
        kind: "program",
        runsLast7d: 0,
        versionHash,
        triggers: [{ kind: "schedule", intervalSec: 60 }],
      },
      sandboxManager,
      nowMs: () => 1_765_900_000_000,
      seq: 1,
      activeWorkItems: [],
    });
    const ok =
      outcome.status === "error" && outcome.updatedProgram.health?.consecutiveFailures === 1;
    return {
      ok,
      detail: ok
        ? "explicit error JSON with exit code 0 failed with status=error and consecutiveFailures=1"
        : `observed status=${outcome.status}, consecutiveFailures=${String(outcome.updatedProgram.health?.consecutiveFailures)}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function checkJudgmentHandoff() {
  const dir = makeTempDir("judgment-handoff");
  let llmCalls = 0;
  let capturedPrompt = "";
  try {
    const crewId = "crew/bench-judgment";
    const crewDir = join(dir, "crews", "crew-bench-judgment");
    const progRel = "software/check_refund.py";
    const progSource = [
      "import json",
      'print(json.dumps({"status": "needs_judgment", "summary": "Refund #88 exceeds $500 threshold", "workItem": {"id": "wi_refund_88", "title": "Review refund #88", "priority": 4, "evidence": ["amount=$620"]}}))',
      "",
    ].join("\n");
    mkdirSync(join(crewDir, "software"), { recursive: true });
    writeFileSync(join(crewDir, progRel), progSource, "utf8");
    const versionHash = computeProgramVersionHash(progSource);

    const { store, wiki, secretVault, orgModel } = makeEnv(dir);
    const bus = createGlobalEventBus();
    const crew = baseCrewFixture(crewId, {
      fleet: {
        triggers: [{ id: "tr_evt", kind: "event", label: "refund.requested" }],
        scripts: [
          {
            id: "prog_refund",
            path: progRel,
            kind: "program",
            runsLast7d: 0,
            versionHash,
            triggers: [{ kind: "event", topic: "refund.requested" }],
          },
        ],
        agents: [],
        actions: [],
      },
    });
    let state = { ...createInitialWorkbenchState(), crews: [crew] };
    const sandboxManager = createSandboxManager({
      dataDir: dir,
      secretVault,
      sandboxRegistry: createSandboxProviderRegistry(fetch),
      getPools: () => state.sandboxPools,
      getControlPlaneUrl: () => "http://127.0.0.1:4310",
      fetchImpl: fetch,
      skipContainerProbes: true,
    });
    const daemon = createCrewDaemon({
      dataDir: dir,
      bus,
      store,
      wiki,
      secretVault,
      sandboxManager,
      pendingWrites: new Map(),
      getMcpServers: () => [],
      nowMs: () => 1_765_900_000_000,
      getState: () => state,
      setState: (next) => {
        state = next;
      },
      getOrgModel: () => orgModel,
      allowLiveCli: false,
      fetchImpl: async (_url, init) => {
        llmCalls += 1;
        capturedPrompt = typeof init?.body === "string" ? init.body : "";
        return makeOpenAiJsonResponse({
          type: "final",
          status: "progressed",
          action: "reviewed_refund_88",
          summary: "Reviewed escalated refund #88",
          nextCheckSeconds: 300,
        });
      },
    });

    await daemon.tickCrew(crewId, {
      triggerKind: "event",
      actor: "stripe-webhook",
      topic: "refund.requested",
      entityKey: "wi_refund_88",
      payload: { refundId: "re_88", amountUsd: 620 },
    });

    const item = readBacklog(crewDir).find((i) => i.id === "wi_refund_88");
    const ok =
      llmCalls === 1 &&
      Boolean(item) &&
      capturedPrompt.includes("Refund #88 exceeds $500 threshold");
    return {
      ok,
      detail: ok
        ? "needs_judgment escalated WorkItem wi_refund_88 to agent with program summary"
        : `llmCalls=${llmCalls}, hasItem=${Boolean(item)}, promptHasSummary=${capturedPrompt.includes("Refund #88")}`,
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeSupportSession(crewId, minutesValue, nowMs) {
  return {
    sessionId: `sess_support_${minutesValue}`,
    crewId,
    configVersion: "v1.0.0",
    startedAtMs: nowMs,
    mode: "live",
    scope: "service",
    events: [
      {
        seq: 1,
        atMs: nowMs,
        kind: "tool_call",
        tool: "support.metrics",
        effect: "read",
        scope: "service",
        args: { window: "7d" },
        result: {
          medianResponseMinutes: minutesValue,
          sampleCount: 120,
          populationCount: 120,
          sourceRevision: "rev_support_1",
        },
        provenance: [{ path: "/", kind: "recorded" }],
      },
    ],
    outcome: {
      passed: true,
      primaryScore: 0.9,
      counterMetric: 0,
      summary: `Measured median first response at ${minutesValue} minutes`,
      kpiReadings: {
        [FROZEN_SUITE_SPEC.supportFixture.metricId]: {
          value: minutesValue,
          unit: "minutes",
          display: `${minutesValue}m`,
          evidence: "Measured from 120 support tickets (100% coverage)",
          measuredAtMs: nowMs,
          sampleSize: 120,
          populationSize: 120,
          sourceRevision: "rev_support_1",
        },
        // Also key by label for legacy reader compatibility on unmodified 0a8a82a
        [FROZEN_SUITE_SPEC.supportFixture.label]: {
          value: minutesValue,
          unit: "minutes",
          display: `${minutesValue}m`,
          evidence: "Measured from 120 support tickets (100% coverage)",
          measuredAtMs: nowMs,
          sampleSize: 120,
          populationSize: 120,
          sourceRevision: "rev_support_1",
        },
      },
    },
  };
}

async function checkMissedTarget() {
  const now = 1_765_900_000_000;
  const crew = baseCrewFixture("crew/bench-support-miss");
  const session = makeSupportSession(
    crew.id,
    FROZEN_SUITE_SPEC.supportFixture.missedCurrentMinutes,
    now,
  );
  const updated = applyEmpiricalCrewMetrics(
    crew,
    [session],
    0.02,
    "Measured 240m response time (no improvement from baseline)",
    undefined,
    "2026-12-16",
    0.02,
  );
  const metric = updated.responsibilities[0]?.metrics[0];
  const progress = updated.goal?.progress ?? 1;
  // Baseline 240m -> current 240m vs 3h (180m) target is a clear miss (0% progress, NOT on_track/exceeding).
  const statusIsMiss = metric?.status !== "on_track" && metric?.status !== "exceeding";
  const progressReflectsMiss = progress <= 0.1;
  const ok = statusIsMiss && progressReflectsMiss;
  return {
    ok,
    detail: ok
      ? `240m vs 3h target registered as status=${String(metric?.status)}, progress=${progress}`
      : `expected miss (not on_track, progress<=0.1), got status=${String(metric?.status)}, progress=${progress}`,
  };
}

async function checkTargetMet() {
  const now = 1_765_900_000_000;
  const crew = baseCrewFixture("crew/bench-support-met");
  const session = makeSupportSession(
    crew.id,
    FROZEN_SUITE_SPEC.supportFixture.metCurrentMinutes,
    now,
  );
  const updated = applyEmpiricalCrewMetrics(
    crew,
    [session],
    0.02,
    "Measured 60m response time (beats 3h target)",
    undefined,
    "2026-12-16",
    0.02,
  );
  const metric = updated.responsibilities[0]?.metrics[0];
  const progress = updated.goal?.progress ?? 0;
  const statusIsMet = metric?.status === "on_track" || metric?.status === "exceeding";
  const ok = statusIsMet && progress >= 0.99;
  return {
    ok,
    detail: ok
      ? `60m vs 3h target registered as status=${String(metric?.status)}, progress=${progress}`
      : `expected met (on_track/exceeding, progress=1), got status=${String(metric?.status)}, progress=${progress}`,
  };
}

const CHECK_RUNNERS = {
  blocked: checkBlocked,
  waiting: checkWaiting,
  "owner-roundtrip": checkOwnerRoundtrip,
  "approval-restart": checkApprovalRestart,
  "url-only-completion": checkUrlOnlyCompletion,
  "unsupported-live-receipt": checkUnsupportedLiveReceipt,
  "dry-run-delivery": checkDryRunDelivery,
  "program-handled": checkProgramHandled,
  "program-error": checkProgramError,
  "judgment-handoff": checkJudgmentHandoff,
  "missed-target": checkMissedTarget,
  "target-met": checkTargetMet,
};

function readGitHead() {
  try {
    return execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    return "unknown";
  }
}

function percentile(values, p) {
  if (values.length === 0) {
    return null;
  }
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

function collectLocalSessionDiagnostics(fromIso, toIso) {
  const fromMs = Date.parse(fromIso);
  const toMs = Date.parse(toIso);
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || fromMs >= toMs) {
    throw new Error(`Invalid --from / --to ISO window: ${fromIso} .. ${toIso}`);
  }
  const candidateDirs = [
    join(
      homedir(),
      "Library",
      "Application Support",
      "@horizon",
      "desktop",
      "control-plane",
      "sessions",
    ),
    join(homedir(), ".horizon", "sessions"),
  ];
  const sessions = [];
  for (const dir of candidateDirs) {
    if (!existsSync(dir)) {
      continue;
    }
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".jsonl")) {
        continue;
      }
      const lines = readFileSync(join(dir, file), "utf8")
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean);
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          if (
            typeof rec.startedAtMs === "number" &&
            rec.startedAtMs >= fromMs &&
            rec.startedAtMs <= toMs
          ) {
            sessions.push(rec);
          }
        } catch {
          // Ignore malformed JSONL lines.
        }
      }
    }
  }

  let blockedPasses = 0;
  let waitingPasses = 0;
  let zeroToolPasses = 0;
  let verifiedCompletions = 0;
  let totalTurns = 0;
  let totalCostUsd = 0;
  const durationsSec = [];
  const seenWrites = new Set();
  let duplicateExternalWrites = 0;

  for (const s of sessions) {
    const events = Array.isArray(s.events) ? s.events : [];
    const toolCalls = events.filter((e) => e.kind === "tool_call");
    const llmTurns = events.filter((e) => e.kind === "llm_turn");
    totalTurns += llmTurns.length;
    totalCostUsd += llmTurns.reduce((sum, e) => sum + (Number(e.costUsd) || 0), 0);
    const lastAt = events.reduce((m, e) => Math.max(m, Number(e.atMs) || m), s.startedAtMs);
    durationsSec.push(Math.max(0, (lastAt - s.startedAtMs) / 1000));
    const passed = s.outcome?.passed === true;
    const outcomeStatus = s.outcome?.status;
    if (passed && outcomeStatus === "blocked") {
      blockedPasses += 1;
    }
    if (passed && outcomeStatus === "waiting") {
      waitingPasses += 1;
    }
    if (passed && toolCalls.length === 0) {
      zeroToolPasses += 1;
    }
    if (
      s.outcome?.outcomeAxes?.liveDeliveryConfirmed &&
      s.outcome?.outcomeAxes?.independentVerificationPassed
    ) {
      verifiedCompletions += 1;
    }
    for (const tc of toolCalls) {
      if (tc.effect === "write") {
        const key = `${s.crewId}:${tc.tool}:${JSON.stringify(tc.args ?? {})}`;
        if (seenWrites.has(key)) {
          duplicateExternalWrites += 1;
        } else {
          seenWrites.add(key);
        }
      }
    }
  }

  return {
    window: { from: fromIso, to: toIso },
    sessionsInspected: sessions.length,
    blockedPasses,
    waitingPasses,
    zeroToolPasses,
    duplicateExternalWrites,
    verifiedCompletions,
    medianDurationSec: percentile(durationsSec, 50),
    p90DurationSec: percentile(durationsSec, 90),
    totalModelTurns: totalTurns,
    totalCostUsd: Number(totalCostUsd.toFixed(4)),
    costPerVerifiedResultUsd:
      verifiedCompletions > 0 ? Number((totalCostUsd / verifiedCompletions).toFixed(4)) : null,
    independentBusinessImpact: "unavailable (requires independent external outcome records)",
    humanAdoptionAndHandlingMinutes: "unavailable (requires prospective pilot measurement)",
  };
}

function parseCli(argv) {
  const opts = {
    capture: null,
    compare: null,
    out: null,
    from: null,
    to: null,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--capture" && argv[i + 1]) {
      opts.capture = argv[++i];
    } else if (arg === "--compare" && argv[i + 1]) {
      opts.compare = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      opts.out = argv[++i];
    } else if (arg === "--from" && argv[i + 1]) {
      opts.from = argv[++i];
    } else if (arg === "--to" && argv[i + 1]) {
      opts.to = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return opts;
}

async function runSuite() {
  const results = [];
  for (const spec of FROZEN_SUITE_SPEC.checks) {
    const runner = CHECK_RUNNERS[spec.id];
    const started = Date.now();
    let res;
    try {
      res = await runner();
    } catch (err) {
      res = {
        ok: false,
        detail: `threw error: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    results.push({
      id: spec.id,
      phase: spec.phase,
      passed: Boolean(res.ok),
      durationMs: Date.now() - started,
      detail: res.detail,
    });
  }
  const passedCount = results.filter((r) => r.passed).length;
  return {
    schemaVersion: 1,
    suiteDigest: SUITE_DIGEST,
    gitCommit: readGitHead(),
    nodeVersion: process.version,
    capturedAt: new Date().toISOString(),
    total: results.length,
    passed: passedCount,
    failed: results.length - passedCount,
    checks: results,
  };
}

function writeOnceJson(filePath, data) {
  const abs = resolve(filePath);
  if (existsSync(abs)) {
    throw new Error(`Refusing to overwrite existing write-once report: ${filePath}`);
  }
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

async function main() {
  let opts;
  try {
    opts = parseCli(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`Argument error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(2);
  }

  let baseline = null;
  if (opts.compare) {
    const baseAbs = resolve(opts.compare);
    if (!existsSync(baseAbs)) {
      process.stderr.write(`Baseline report not found: ${opts.compare}\n`);
      process.exit(2);
    }
    try {
      baseline = JSON.parse(readFileSync(baseAbs, "utf8"));
    } catch (err) {
      process.stderr.write(
        `Failed to parse baseline JSON: ${err instanceof Error ? err.message : String(err)}\n`,
      );
      process.exit(2);
    }
    if (baseline.suiteDigest !== SUITE_DIGEST) {
      process.stderr.write(
        `Frozen benchmark digest mismatch! Baseline=${baseline.suiteDigest} Current=${SUITE_DIGEST}\n`,
      );
      process.exit(2);
    }
  }

  const report = await runSuite();

  if (opts.from || opts.to) {
    if (!opts.from || !opts.to) {
      process.stderr.write("Both --from and --to ISO timestamps are required together.\n");
      process.exit(2);
    }
    try {
      report.historyDiagnostics = collectLocalSessionDiagnostics(opts.from, opts.to);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    }
  }

  if (baseline) {
    const baseById = new Map((baseline.checks ?? []).map((c) => [c.id, c]));
    report.comparison = {
      baselinePath: opts.compare,
      baselineCommit: baseline.gitCommit,
      baselinePassed: baseline.passed,
      candidatePassed: report.passed,
      regressions: [],
      improvements: [],
    };
    process.stdout.write(
      `\nHorizon Outcome Benchmark — ${report.passed}/${report.total} passed (baseline ${baseline.passed}/${baseline.total}, digest ${SUITE_DIGEST.slice(0, 12)})\n\n`,
    );
    for (const c of report.checks) {
      const prev = baseById.get(c.id);
      const prevStr = prev ? (prev.passed ? "PASS" : "FAIL") : "NEW ";
      const curStr = c.passed ? "PASS" : "FAIL";
      let tag = "   ";
      if (prev && !prev.passed && c.passed) {
        tag = "+  ";
        report.comparison.improvements.push(c.id);
      } else if (prev?.passed && !c.passed) {
        tag = "REG";
        report.comparison.regressions.push(c.id);
      }
      process.stdout.write(
        `  [${tag}] ${c.id.padEnd(26)} ${prevStr} -> ${curStr}  (${c.durationMs}ms)  ${c.detail}\n`,
      );
    }
    process.stdout.write("\n");
  } else {
    process.stdout.write(
      `\nHorizon Outcome Benchmark — ${report.passed}/${report.total} passed (digest ${SUITE_DIGEST.slice(0, 12)})\n\n`,
    );
    for (const c of report.checks) {
      process.stdout.write(
        `  [${c.passed ? "PASS" : "FAIL"}] ${c.id.padEnd(26)} (${c.durationMs}ms)  ${c.detail}\n`,
      );
    }
    process.stdout.write("\n");
  }

  if (opts.capture) {
    try {
      writeOnceJson(opts.capture, report);
      process.stdout.write(`Captured report to ${opts.capture}\n`);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    }
    process.exit(0);
  }

  if (opts.out) {
    try {
      writeOnceJson(opts.out, report);
      process.stdout.write(`Saved comparison report to ${opts.out}\n`);
    } catch (err) {
      process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(2);
    }
  }

  const hasRegression = (report.comparison?.regressions.length ?? 0) > 0;
  process.exit(report.failed === 0 && !hasRegression ? 0 : 1);
}

main().catch((err) => {
  process.stderr.write(
    `Fatal benchmark error: ${err instanceof Error ? err.stack : String(err)}\n`,
  );
  process.exit(2);
});
