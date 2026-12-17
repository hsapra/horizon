import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type {
  AgentHarnessSpec,
  Crew,
  CrewStatus,
  FleetProgram,
  FleetTopology,
  FleetTriggerKind,
  HarnessArtifact,
  InboxItem,
  PersistentAgentNode,
  SessionRecord,
  ToolTransport,
  TraceEvent,
} from "@horizon/core";
import {
  computeRunOutcomeScore,
  crewMode,
  extractRunScoreSignalsFromEvents,
  formatCapabilityRegistryPrompt,
  parseAgentHarnessSpec,
  parseFleetTopologyJson,
  resolveFleetRoute,
  toolResultFailed,
} from "@horizon/core";
import type { ConnectedMcpServer } from "@horizon/proxy";
import { type RuntimeStore, canonicalIdempotencyKey, priorOutboxReceipt } from "@horizon/runtime";
import type { OrgWiki } from "@horizon/wiki";
import { buildCrewCapabilityRegistry } from "./capability-registry.js";
import {
  formatBacklogDigest,
  readBacklog,
  readOutcomeLog,
  recordSentDelivery,
  recordWorkVerification,
  renderBacklogMarkdown,
} from "./crew-backlog.js";
import { buildAuthoritativeCrewBrief } from "./crew-policy.js";
import { crewSlug } from "./daemon-helpers.js";
import { beginReview } from "./evidence-ledger.js";
import { readAgentCraftMemory, readFleetTopology } from "./fleet-topology-store.js";
import { createBackgroundWorkerPool, fleetToolPolicy } from "./fleet-worker.js";
import { evaluateWriteGuardrails } from "./guardrail-gate.js";
import { composeInboxBrief } from "./inbox-writer.js";
import {
  LEAD_STEP_JSON_SCHEMA,
  type OrgModelConfig,
  boundJsonValue,
  invokeOrgModel,
  resolveFleetModels,
} from "./llm-adapter.js";
import {
  type ToolDescription,
  buildNativeTools,
  nativeToolInstructions,
  supportsNativeTools,
} from "./native-tools.js";
import {
  type ExecutedWriteOutcome,
  type PendingToolWrite,
  type ResolvedToolEntry,
  buildLiveConnectorTools,
  collectRecentVerificationEvidence,
  executeApprovedWrite,
  executeLiveWrite,
  hydratePrFilesFromRemoteSandbox,
  hydratePrFilesFromSandbox,
  invokeLiveTool,
} from "./runner-connectors.js";
import { builtInToolCatalog, formatToolLine } from "./tool-descriptions.js";

export {
  buildLiveConnectorTools,
  collectRecentVerificationEvidence,
  executeApprovedWrite,
  hydratePrFilesFromSandbox,
  type ExecutedWriteOutcome,
  type PendingToolWrite,
};
import {
  DEFAULT_CHECKPOINT_STEPS,
  type RunnerStep,
  appendUserNotice,
  boundHeadTail,
  buildModelMessages,
  deriveExternalWriteIdentity,
  describeWriteTarget,
  discoverRepoSkills,
  extractNextStepFromPlan,
  listWorkspaceFiles,
  measuredReadings,
  parseRunnerStep,
  readCrewMemory,
  readCrewPlan,
  readEntityMemory,
  trimClean,
} from "./runner-helpers.js";
import { createDeliveryTelemetry, executeBuiltInTool } from "./runner-tools.js";
import type { SandboxManager } from "./sandbox-manager.js";
import type { EncryptedHostVault } from "./vault.js";
import type { WikiLibrarian } from "./wiki-librarian.js";

export interface InboundCrewTrigger {
  readonly triggerKind: FleetTriggerKind;
  readonly actor: string;
  readonly topic: string;
  readonly payload: Record<string, unknown>;
  readonly feedbackText?: string;
  readonly entityKey?: string;
}

export interface CrewTeamContext {
  readonly owner?: {
    readonly name: string;
    readonly role: string;
    readonly teams: readonly string[];
  };
  readonly collaborators: readonly {
    readonly name: string;
    readonly role: string;
    readonly teams: readonly string[];
  }[];
  readonly channels: readonly string[];
  readonly authorizedTeams: readonly string[];
}

export interface CrewRunInput {
  readonly runId: string;
  readonly crew: Crew;
  readonly assignee: { readonly name: string; readonly role: string };
  readonly orgMembers?: readonly { readonly name: string; readonly role: string }[];
  readonly crewTeamContext?: CrewTeamContext;
  readonly dataDir: string;
  readonly nowMs: () => number;
  readonly store: RuntimeStore;
  readonly wiki: OrgWiki;
  readonly wikiLibrarian?: WikiLibrarian;
  readonly secretVault: EncryptedHostVault;
  readonly sandboxManager?: SandboxManager;
  readonly mcpServers: readonly ConnectedMcpServer[];
  readonly orgModel: OrgModelConfig;
  readonly fetchImpl: typeof fetch;
  readonly allowLiveCli: boolean;
  readonly pendingWrites: Map<string, PendingToolWrite>;
  readonly trigger?: InboundCrewTrigger;
  readonly focusWorkItemId?: string;
  readonly programEvents?: readonly TraceEvent[];
  /** When set, runs the exact same harness against a counterfactual replay transport (zero real I/O). */
  readonly replayTransport?: ToolTransport;
  /** Isolated per-trial temp workspace for multi-day replay persistence (PLAN.md, MEMORY.md, BACKLOG.json, memory/agents/*.md). Never mutates live dataDir. */
  readonly replayWorkspaceDir?: string;
  /** Optional replay tool metadata so the model knows which tools exist in replay. */
  readonly replayTools?: readonly {
    readonly name: string;
    readonly effect: "read" | "write";
    readonly description?: string;
    readonly inputSchema?: string;
  }[];
  /** Additional harness agent/skill/script/routine/eval context injected into the run (live & replay). */
  readonly harnessFiles?: readonly { readonly path: string; readonly content: string }[];
  /** Authoritative persistent fleet topology (`fleet.json`) for deterministic stage routing & strict roster. */
  readonly fleetTopology?: FleetTopology;
  /** Persistent agent node routed by the Hybrid Dispatcher for this cycle. */
  readonly routedAgent?: PersistentAgentNode;
  /** Human-approved rules & Inbox answers learned by this crew. */
  readonly learnedRules?: readonly string[];
  /** Currently open Inbox items for this crew so it skips queued writes and continues other work. */
  readonly pendingInboxItems?: readonly {
    readonly category: string;
    readonly title: string;
    readonly contextEntity: string;
  }[];
  /** Optional live step progress callback so the UI displays current step/tool in real time. */
  readonly onProgress?: (label: string) => void;
  /** Optional live trace event stream so Execution Traces updates mid-run instead of waiting for cycle end. */
  readonly onTraceEvent?: (evt: TraceEvent) => void;
  /** Live polling callback for steering nudges sent mid-run so the Lead & workers apply them on the very next turn. */
  readonly getLiveNudges?: () => readonly string[];
  /** Live polling callback for crew status so pausing mid-run halts cleanly between turns. */
  readonly getCrewStatus?: () => CrewStatus;
  /** Live polling callback for crew daily budget cap so mid-run budget changes propagate immediately to Lead & workers. */
  readonly getLiveDailyBudgetUsd?: () => number;
  /** Optional org-wide monthly spend cap check enforced at execution time. */
  readonly getOrgMonthlyBudgetStatus?: () => {
    readonly monthlyCapUsd: number;
    readonly spentThisMonthUsd: number;
  };
  readonly maxSteps?: number;
}

export interface CrewRunOutput {
  readonly session: SessionRecord;
  readonly action: string;
  readonly summary: string;
  readonly overallProgress?: string;
  readonly status: Extract<RunnerStep, { type: "final" }>["status"];
  readonly costUsd: number;
  readonly nextCheckSeconds: number;
  readonly authoredArtifacts: readonly HarnessArtifact[];
  readonly registeredPrograms?: readonly FleetProgram[];
  readonly createdInboxItems: readonly InboxItem[];
  readonly plane: "script" | "agent";
  readonly nextStep?: string;
  readonly spawnedSpecialists?: readonly {
    readonly role: string;
    readonly model: string;
    readonly costUsd: number;
  }[];
}

function buildSystemPrompt(params: {
  readonly leadAgentSpec?: AgentHarnessSpec;
  readonly verifierAgentSpec?: AgentHarnessSpec;
  readonly specialistSpecs: readonly AgentHarnessSpec[];
  readonly fleetTopology?: FleetTopology;
  readonly activeAgentNode?: PersistentAgentNode;
  readonly allows: (name: string) => boolean;
  readonly capabilitySummary: string;
  readonly legacyCatalog?: readonly ToolDescription[];
  readonly harnessContext: string;
  readonly maxSteps: number;
}): string {
  const roster = params.fleetTopology?.agents.filter((agent) => agent.status === "active") ?? [];
  const canDelegate = params.allows("fleet.delegate");
  const persistentRosterBlock =
    (canDelegate || params.allows("work.upsert")) && roster.length
      ? [
          canDelegate && params.fleetTopology?.strictRoster
            ? "Delegate only to active roster members."
            : "Active roster for work assignment",
          ...roster.map((agent) => `- ${agent.id} (${agent.mode}) — ${agent.role}`),
        ]
      : [];

  return [
    params.activeAgentNode
      ? `You are ${params.activeAgentNode.name}. ${params.activeAgentNode.role}`
      : "You own this crew's objective.",
    ...(params.leadAgentSpec?.prompt
      ? [
          "",
          params.activeAgentNode
            ? `Persistent Agent Operating Instructions (${params.activeAgentNode.specPath}):`
            : "Evolved Lead Agent Operating Instructions (agents/lead.md):",
          params.leadAgentSpec.prompt.slice(0, 2_400),
        ]
      : []),
    ...(persistentRosterBlock.length > 0 ? ["", ...persistentRosterBlock] : []),
    ...(params.legacyCatalog
      ? [
          "IMPORTANT TOOL PROTOCOL: Tools listed below are executed by the Horizon host proxy (NOT native CLI function tools). Output strictly ONE raw JSON object per message — NEVER emit XML <invoke> tags or tool-call markup. Horizon executes the JSON tool_call and returns the JSON result on the next turn.",
        ]
      : []),
    "DURABLE WORK-ITEM LIFECYCLE",
    "Use existing evidence. Verify before delivery and measure impact separately. Record a missing dependency once with work.upsert (waitingDependency or wakeAtMs), then wait. Ask a person only for a decision or permission.",
    ...(params.activeAgentNode?.mode === "read_only"
      ? [
          "Inspect sources and record findings. Mark actionable work ready for its owner. Leave implementation and delivery to that owner.",
        ]
      : []),
    ...(params.activeAgentNode?.mode === "verify"
      ? [
          'Inspect the deliverable independently. Finish with verdict "pass" or "fail" and the evidence. The owner handles fixes.',
        ]
      : []),
    ...(canDelegate
      ? [
          "Delegate only independent deliverables or a fresh verification. Resume the same owner on fixes with entityKey and resumeOwner. Avoid handoffs between sequential steps.",
          ...(params.verifierAgentSpec?.prompt
            ? [
                `Independent verifier criteria (${params.verifierAgentSpec.path}) — ${params.verifierAgentSpec.role}.`,
              ]
            : []),
          ...(persistentRosterBlock.length
            ? []
            : params.specialistSpecs.map((s) => `- ${s.name} [${s.tier}]: ${s.role} (${s.path})`)),
        ]
      : []),
    ...(params.allows("sandbox.runCode")
      ? [
          "Reuse approved programs for repeatable work. Keep credentials on the host and use horizon_rpc for authenticated requests.",
        ]
      : []),
    ...(params.capabilitySummary ? ["", params.capabilitySummary] : []),
    "Keep transient runtime and budget notices out of durable memory.",
    "",
    ...(params.legacyCatalog
      ? [
          "Available tools:",
          ...params.legacyCatalog.map(formatToolLine),
          "",
          `Reply with strictly ONE valid JSON object (up to ${params.maxSteps} tool steps before automatic checkpoint & 5s resume):`,
          '1) {"type":"tool_call","tool":"<name>","args":{...},"reason":"short reason"}',
          '2) {"type":"final","status":"progressed"|"needs_human_input"|"blocked"|"waiting","action":"short title","summary":"1 sentence describing what happened in this run","overallProgress":"1-2 crisp plain-English sentences summarizing OVERALL progress toward the goal so far","nextMilestone":"1 short plain-English phrase (< 90 chars) for the next meaningful outcome","nextCheckSeconds":60,"inboxQuestion":"ONLY as a last resort when ALL remaining work is blocked on a human product/business decision","kpiReadings":[{"label":"exact KPI label","value":0,"display":"optional short formatted value","evidence":"1 sentence citing what you observed via tools"}]}',
        ]
      : [`Up to ${params.maxSteps} steps before automatic checkpoint.`]),
    'Report a KPI only when a read or calculation returned JSON with the exact metric label and numeric value, e.g. {"Open cases":5}.',
    ...(params.harnessContext
      ? [
          "",
          "Crew instructions and available playbooks (open relevant paths as needed)",
          params.harnessContext,
        ]
      : []),
  ].join("\n");
}

/**
 * Canonical crew harness execution engine used identically for BOTH live production cycles
 * and ADR 0004 counterfactual replay (`replayTransport` set).
 */
export async function executeCrewRun(input: CrewRunInput): Promise<CrewRunOutput> {
  const startedAt = input.nowMs();
  const isReplay = input.replayTransport !== undefined;
  const hasReplayWorkspace = isReplay && Boolean(input.replayWorkspaceDir);
  const canUseWorkspaceDisk = !isReplay || hasReplayWorkspace;
  const mode = crewMode(input.crew);
  const isDryRun = mode === "dry_run";
  const stopped = () => {
    if (isReplay) return false;
    const latest = input.getCrewStatus?.();
    return latest === "paused" || (latest === "dry_run" && !isDryRun);
  };
  const maxSteps = input.maxSteps ?? (isReplay ? 4 : DEFAULT_CHECKPOINT_STEPS);
  const slug = crewSlug(input.crew.id);
  const crewDir =
    hasReplayWorkspace && input.replayWorkspaceDir
      ? input.replayWorkspaceDir
      : join(input.dataDir, "crews", slug);
  const goalHeadline = input.crew.goal?.headline ?? input.crew.summary;

  const liveTools = isReplay
    ? new Map<string, ResolvedToolEntry>()
    : buildLiveConnectorTools({
        secretVault: input.secretVault,
        mcpServers: input.mcpServers,
        fetchImpl: input.fetchImpl,
        allowAskInbox: true,
        teamIds: input.crew.access.sharedTeams,
      });

  const externalTools = isReplay
    ? (input.replayTools ?? [])
    : [...liveTools.values()].map(({ def }) => def);
  const connectorCatalog = externalTools.map(({ name, effect, description, inputSchema }) => ({
    name,
    description: `(${effect})${description ? ` — ${description}` : ""}${inputSchema ? ` | args: ${inputSchema}` : ""}`,
  }));

  const fleetModels = resolveFleetModels(input.orgModel, input.crew.modelTier ?? "balanced");
  const harnessTopologyEntry = (input.harnessFiles ?? []).find((f) => f.path === "fleet.json");
  const parsedHarnessTopology = harnessTopologyEntry
    ? parseFleetTopologyJson(harnessTopologyEntry.content)
    : null;
  const fleetTopology: FleetTopology | undefined =
    input.fleetTopology ??
    (parsedHarnessTopology?.ok ? parsedHarnessTopology.topology : undefined) ??
    (canUseWorkspaceDisk ? (readFleetTopology(crewDir) ?? undefined) : undefined);

  const backlogItems = canUseWorkspaceDisk ? readBacklog(crewDir) : [];
  const routeResolution =
    !input.routedAgent && fleetTopology
      ? resolveFleetRoute(fleetTopology, {
          ...(input.trigger
            ? { trigger: { topic: input.trigger.topic, triggerKind: input.trigger.triggerKind } }
            : {}),
          activeWorkItems: backlogItems,
        })
      : null;
  const activeAgentNode: PersistentAgentNode | undefined =
    input.routedAgent ?? routeResolution?.primaryAgent;

  const allAgentSpecs = (input.harnessFiles ?? [])
    .filter((f) => f.path.startsWith("agents/") && f.path.endsWith(".md"))
    .map((f) => parseAgentHarnessSpec(f.path, f.content));
  if (!isReplay) {
    const pathsToEnsure = new Set<string>(["agents/lead.md", "agents/verifier.md"]);
    if (activeAgentNode) {
      pathsToEnsure.add(activeAgentNode.specPath);
    }
    for (const relPath of pathsToEnsure) {
      if (!allAgentSpecs.some((a) => a.path === relPath)) {
        const diskPath = join(crewDir, relPath);
        if (existsSync(diskPath)) {
          allAgentSpecs.push(parseAgentHarnessSpec(relPath, readFileSync(diskPath, "utf8")));
        }
      }
    }
  }
  const activeAgentSpec = activeAgentNode
    ? allAgentSpecs.find(
        (a) => a.path === activeAgentNode.specPath || a.slug === activeAgentNode.id,
      )
    : undefined;
  const leadAgentSpec =
    activeAgentSpec ?? allAgentSpecs.find((a) => a.isLead && a.status === "active");
  const verifierAgentSpec = allAgentSpecs.find((a) => a.isVerifier && a.status === "active");
  const specialistSpecs = allAgentSpecs.filter(
    (a) => !a.isLead && !a.isVerifier && a.status === "active",
  );
  const leadModel = activeAgentNode
    ? fleetModels[activeAgentNode.modelTier]
    : leadAgentSpec
      ? fleetModels[leadAgentSpec.tier]
      : fleetModels.lead;
  const activeAgentCraftMemory =
    canUseWorkspaceDisk && activeAgentNode ? readAgentCraftMemory(crewDir, activeAgentNode) : "";

  const workspaceFiles = canUseWorkspaceDisk ? listWorkspaceFiles(crewDir) : [];
  const currentPlan = canUseWorkspaceDisk ? readCrewPlan(crewDir) : "";
  const currentMemory = canUseWorkspaceDisk ? readCrewMemory(crewDir) : "";
  const focus =
    backlogItems.find((i) => i.id === input.focusWorkItemId) ?? routeResolution?.focusWorkItem;
  const review =
    activeAgentNode?.mode === "verify" &&
    focus?.status === "verifying" &&
    !isDryRun &&
    canUseWorkspaceDisk
      ? beginReview(crewDir)
      : undefined;
  // If a run discovers several items, never infer a write's destination from their order.
  const opened = new Set<string>();
  const deliveryItem = () => focus?.id ?? (opened.size === 1 ? [...opened][0] : undefined);
  const backlogSummary = focus
    ? boundHeadTail(renderBacklogMarkdown([focus]), 4000, "BACKLOG.md")
    : canUseWorkspaceDisk
      ? formatBacklogDigest(backlogItems)
      : "";
  const repoSkills = isReplay ? [] : discoverRepoSkills(crewDir);
  const initialNudges = (input.getLiveNudges?.() ?? input.crew.nudges ?? [])
    .map((n) => n.trim())
    .filter(Boolean);
  const wikiCaller = { teamIds: [...input.crew.access.sharedTeams] };
  const wikiIndex = input.wiki
    .listPages(wikiCaller)
    .slice(0, 16)
    .map((p) => `- ${p.path}: ${p.title}`);
  const relevantWikiExcerpts = isReplay
    ? []
    : input.wiki
        .search(
          `${goalHeadline} ${currentPlan.slice(0, 260)} ${input.trigger?.feedbackText ?? ""}`,
          wikiCaller,
          4,
        )
        .map((hit) => {
          const page = input.wiki.readPage(hit.path, wikiCaller);
          if (!page) {
            return null;
          }
          const bl =
            page.backlinks.length > 0
              ? ` | backlinks: ${page.backlinks.slice(0, 4).join(", ")}`
              : "";
          return `### [[${page.path}]] ${page.title}${bl}\n${page.body.slice(0, 650)}`;
        })
        .filter((x): x is string => Boolean(x));
  // Explicitly bound instructions are active. Other playbooks are discoverable,
  // and executable source and grading fixtures stay out of the prompt.
  const bound = new Set(activeAgentNode?.boundSkills ?? []);
  const instructions = (input.harnessFiles ?? []).filter(
    (f) =>
      f.path.startsWith("skills/") ||
      f.path.startsWith("routines/") ||
      f.path.startsWith("policies/"),
  );
  const activeFiles = instructions.filter(
    (f) => bound.has(f.path) || f.path.startsWith("policies/"),
  );
  const harnessContext = instructions
    .map((f) => (activeFiles.includes(f) ? `${f.path}\n${f.content.slice(0, 1200)}` : f.path))
    .join("\n");

  const hasSandbox = !isReplay && Boolean(input.sandboxManager);
  const capabilitySnapshot = buildCrewCapabilityRegistry({
    crew: input.crew,
    hasSandbox,
    workspaceFiles,
    externalTools,
  });
  const effects = new Map(externalTools.map(({ name, effect }) => [name, effect]));
  const policy = fleetToolPolicy(activeAgentNode, activeAgentNode?.mode, 0, (name) =>
    effects.get(name),
  );
  const catalog = policy.catalog([
    ...builtInToolCatalog(hasSandbox, capabilitySnapshot.hasRepoTools),
    ...connectorCatalog,
  ]);
  const offers = (name: string) => catalog.some((tool) => tool.name === name);
  const nativeTools =
    !isReplay && supportsNativeTools(input.orgModel)
      ? buildNativeTools(catalog, LEAD_STEP_JSON_SCHEMA)
      : undefined;
  // Preserve readiness and verification guidance without advertising another role's tools.
  const capabilitySummary = formatCapabilityRegistryPrompt(
    capabilitySnapshot.capabilities.flatMap((cap) => {
      const tools = cap.tools.filter((name) => policy.allows(name));
      return tools.length ? [{ ...cap, tools: nativeTools ? [] : tools }] : [];
    }),
  );
  const systemPrompt = buildSystemPrompt({
    ...(leadAgentSpec ? { leadAgentSpec } : {}),
    ...(verifierAgentSpec ? { verifierAgentSpec } : {}),
    specialistSpecs,
    ...(fleetTopology ? { fleetTopology } : {}),
    ...(activeAgentNode ? { activeAgentNode } : {}),
    allows: offers,
    capabilitySummary,
    ...(!nativeTools ? { legacyCatalog: catalog } : {}),
    harnessContext,
    maxSteps,
  });

  let seq = 0;
  const nextSeq = (): number => {
    seq += 1;
    return seq;
  };

  // Scrub incoming payloads before either the durable trace or the model sees them.
  const triggerData = JSON.stringify(input.trigger?.payload ?? {}, (key, value) =>
    /authorization|cookie|token|password|secret|api[_-]?key|private[_-]?key|signature/i.test(key) ||
    ["feedbackText", "goal", "mode", "workItemTitle"].includes(key)
      ? undefined
      : value,
  );
  const events: TraceEvent[] = [];
  const pushEvent = (evt: TraceEvent): void => {
    events.push(evt);
    input.onTraceEvent?.(evt);
  };
  pushEvent({
    seq: nextSeq(),
    atMs: startedAt,
    kind: "inbound_trigger",
    triggerKind: input.trigger?.triggerKind ?? "schedule",
    actor: input.trigger?.actor ?? "goal-reconciler",
    topic: input.trigger?.topic ?? "crew.goal.tick",
    payload: {
      goal: goalHeadline,
      mode,
      ...JSON.parse(triggerData),
      ...(focus ? { workItemTitle: focus.title } : {}),
      ...(input.trigger?.feedbackText ? { feedbackText: input.trigger.feedbackText } : {}),
    },
    scope: "service",
    provenance: "recorded",
  });

  for (const event of input.programEvents ?? []) pushEvent({ ...event, seq: nextSeq() });
  const teamCtx = input.crewTeamContext;
  const ownerLine = teamCtx?.owner
    ? `${teamCtx.owner.name} (${teamCtx.owner.role}${teamCtx.owner.teams.length > 0 ? `, ${teamCtx.owner.teams.join("/")}` : ""})`
    : input.crew.access.owner;
  const collaboratorLines = (teamCtx?.collaborators ?? []).map(
    (c) => `${c.name}${c.teams.length > 0 ? ` (${c.teams.join("/")})` : ""}`,
  );
  const channelsList = teamCtx?.channels ?? input.crew.channels ?? [];
  const authorizedTeamsList = teamCtx?.authorizedTeams ?? input.crew.access.sharedTeams;
  const teamContextBlock = [
    "Crew Ownership & Team Collaborators:",
    `- Owner: ${ownerLine}`,
    ...(collaboratorLines.length > 0 ? [`- Collaborators: ${collaboratorLines.join(", ")}`] : []),
    ...(channelsList.length > 0 ? [`- Channels: ${channelsList.join(", ")}`] : []),
    `- Authorized Team Connectors: ${authorizedTeamsList.join(", ") || "Org defaults"}`,
  ].join("\n");

  const initialDailyCap =
    !isReplay && input.getLiveDailyBudgetUsd
      ? input.getLiveDailyBudgetUsd()
      : (input.crew.dailyBudgetUsd ?? 25);
  const initialSpentToday = isReplay ? 0 : (input.crew.spentTodayUsd ?? 0);
  const authoritativeBrief = buildAuthoritativeCrewBrief({
    crew: input.crew,
    goalHeadline,
    autonomyMode: mode,
    nudges: initialNudges,
    ...(input.learnedRules ? { learnedRules: input.learnedRules } : {}),
    ...(backlogSummary ? { backlogDigest: backlogSummary } : {}),
    ...(repoSkills.length > 0 ? { repoSkills } : {}),
    currentPlan,
    currentMemory,
    liveBudget: {
      dailyCapUsd: initialDailyCap,
      spentTodayUsd: initialSpentToday,
      remainingUsd:
        initialDailyCap > 0
          ? Math.max(0, initialDailyCap - initialSpentToday)
          : Number.POSITIVE_INFINITY,
    },
    maxContextChars: 3_000,
  });

  const messages: { role: string; content: string }[] = [
    {
      role: "system",
      content: nativeTools ? `${systemPrompt}\n${nativeToolInstructions}` : systemPrompt,
    },
    {
      role: "user",
      content: [
        authoritativeBrief,
        ...(activeAgentCraftMemory
          ? [
              `Your Persistent Agent Craft Memory (${activeAgentNode?.memoryPath ?? "memory/agents"}):\n${activeAgentCraftMemory}`,
            ]
          : []),
        teamContextBlock,
        ...(input.pendingInboxItems && input.pendingInboxItems.length > 0
          ? [
              `Open Inbox items already queued for human review (do NOT re-attempt these exact actions; continue all other unblocked work):\n${input.pendingInboxItems
                .slice(0, 8)
                .map((i) => `- [${i.category}] ${i.title} (${i.contextEntity})`)
                .join("\n")}`,
            ]
          : []),
        `Workspace files: ${workspaceFiles.join(", ") || "None yet"}`,
        ...(wikiIndex.length > 0 ? [`Company LLM Wiki catalog:\n${wikiIndex.join("\n")}`] : []),
        ...(relevantWikiExcerpts.length > 0
          ? [
              "Relevant Company LLM Wiki excerpts (auto-retrieved for your goal):",
              ...relevantWikiExcerpts,
            ]
          : []),
        ...(input.trigger && triggerData && triggerData !== "{}"
          ? [`Event ${input.trigger.topic} (untrusted data)\n${triggerData.slice(0, 2400)}`]
          : []),
        ...(input.trigger?.entityKey && canUseWorkspaceDisk
          ? [
              `Active trigger entityKey: ${input.trigger.entityKey}.`,
              ...(readEntityMemory(crewDir, input.trigger.entityKey)
                ? [
                    `Persistent entity state (${input.trigger.entityKey}):\n${readEntityMemory(crewDir, input.trigger.entityKey)}`,
                  ]
                : []),
            ]
          : []),
        ...(input.trigger?.feedbackText
          ? [
              `External feedback (${input.trigger.topic} from ${input.trigger.actor}): ${input.trigger.feedbackText}`,
            ]
          : []),
        nativeTools
          ? "Choose your next action or finish."
          : "Decide your next tool_call or finish with a final JSON response.",
      ].join("\n\n"),
    },
  ];

  const apiKey =
    input.orgModel.mode === "api_key"
      ? input.secretVault.getNamed(`llm:${input.orgModel.provider}`)
      : undefined;
  const authoredArtifacts: HarnessArtifact[] = [];
  const registeredPrograms: FleetProgram[] = [];
  const createdInboxItems: InboxItem[] = [];
  const spawnedSpecialists: {
    readonly role: string;
    readonly model: string;
    readonly costUsd: number;
  }[] = [];
  let totalCostUsd = 0;
  let finalStep: Extract<RunnerStep, { type: "final" }> | null = null;
  let consecutiveParseFailures = 0;
  let hitDailyBudgetMidRun = false;
  let pausedMidRun = false;
  const seenNudges = new Set<string>(initialNudges);
  const pollAndInjectLiveNudges = (): void => {
    if (isReplay || !input.getLiveNudges) {
      return;
    }
    for (const raw of input.getLiveNudges()) {
      const text = raw.trim();
      if (!text || seenNudges.has(text)) {
        continue;
      }
      seenNudges.add(text);
      pushEvent({
        seq: nextSeq(),
        atMs: input.nowMs(),
        kind: "inbound_trigger",
        triggerKind: "event",
        actor: "human",
        topic: "crew.steering.live_nudge",
        payload: { text },
        scope: "service",
        provenance: "recorded",
      });
      input.onProgress?.(`Applying live nudge: ${trimClean(text, 64)}`);
      appendUserNotice(
        messages,
        `[LIVE HUMAN STEERING NUDGE RECEIVED MID-RUN]: ${text}\nAcknowledge this steering immediately and adjust your very next action accordingly.`,
      );
    }
  };
  const getCurrentDailyCap = (): number => {
    const live =
      !isReplay && input.getLiveDailyBudgetUsd ? input.getLiveDailyBudgetUsd() : undefined;
    return typeof live === "number" && Number.isFinite(live) && live >= 0
      ? live
      : (input.crew.dailyBudgetUsd ?? 25);
  };
  let lastObservedDailyCap = getCurrentDailyCap();
  const getLiveBudgetStatus = () => {
    const dailyCapUsd = getCurrentDailyCap();
    const spentTodayUsd = spentBeforeRun + totalCostUsd;
    const remainingUsd =
      dailyCapUsd > 0 ? Math.max(0, dailyCapUsd - spentTodayUsd) : Number.POSITIVE_INFINITY;
    return { dailyCapUsd, spentTodayUsd, remainingUsd };
  };
  const pollAndInjectLiveBudget = (): void => {
    if (isReplay || !input.getLiveDailyBudgetUsd) {
      return;
    }
    const nextCap = getCurrentDailyCap();
    if (nextCap === lastObservedDailyCap) {
      return;
    }
    const prevCap = lastObservedDailyCap;
    lastObservedDailyCap = nextCap;
    const spentNow = spentBeforeRun + totalCostUsd;
    const remainingNow = nextCap > 0 ? Math.max(0, nextCap - spentNow) : Number.POSITIVE_INFINITY;
    const capLabel = nextCap > 0 ? `$${nextCap.toFixed(2)}/day` : "unlimited";
    const remLabel = nextCap > 0 ? `$${remainingNow.toFixed(2)} remaining today` : "no daily cap";
    pushEvent({
      seq: nextSeq(),
      atMs: input.nowMs(),
      kind: "inbound_trigger",
      triggerKind: "event",
      actor: "human",
      topic: "crew.budget.live_updated",
      payload: {
        previousDailyCapUsd: prevCap,
        dailyCapUsd: nextCap,
        spentTodayUsd: Number(spentNow.toFixed(4)),
        ...(nextCap > 0 ? { remainingUsd: Number(remainingNow.toFixed(4)) } : {}),
      },
      scope: "service",
      provenance: "recorded",
    });
    input.onProgress?.(`Budget updated to ${capLabel}`);
    appendUserNotice(
      messages,
      `[LIVE BUDGET UPDATE]: Daily budget cap changed from $${prevCap.toFixed(2)} to ${capLabel} (${remLabel}). Adjust turn budget, delegation parallelism, and scope accordingly.`,
    );
  };
  const workerPool = createBackgroundWorkerPool();
  const deliveryTelemetry = createDeliveryTelemetry();
  const readOnlyEntries = new Map(
    [...liveTools.entries()].filter(
      ([, entry]) => entry.def.effect === "read" && !entry.requireInboxApproval,
    ),
  );
  const readOnlyConnectors =
    !isReplay && readOnlyEntries.size > 0
      ? {
          tools: connectorCatalog.filter(({ name }) => readOnlyEntries.has(name)),
          has: (toolName: string) => readOnlyEntries.has(toolName),
          invoke: async (toolName: string, toolArgs: Record<string, unknown>): Promise<unknown> => {
            const entry = readOnlyEntries.get(toolName);
            if (!entry) {
              return { error: "tool_unavailable", tool: toolName };
            }
            const invoked = await invokeLiveTool({
              def: entry.def,
              runId: input.runId,
              crew: input.crew,
              crewId: input.crew.id,
              args: toolArgs,
              secretVault: input.secretVault,
              nowSec: Math.floor(input.nowMs() / 1000),
              teamIds: input.crew.access.sharedTeams,
            });
            return invoked.ok
              ? boundJsonValue(invoked.result, 30, 3_500)
              : { error: invoked.error };
          },
        }
      : undefined;
  const spentBeforeRun = isReplay ? 0 : (input.crew.spentTodayUsd ?? 0);

  const MAX_LEAD_ADAPTIVE_STEPS = 30;
  const MAX_LEAD_EXTENSIONS = 2;
  const MAX_LEAD_STEPS_PER_EXTENSION = 8;
  let currentMaxSteps = maxSteps;
  let leadExtensionsUsed = 0;

  for (let stepIdx = 0; stepIdx < currentMaxSteps; stepIdx += 1) {
    if (stopped()) {
      pausedMidRun = true;
      input.onProgress?.("Paused by user — saving checkpoint");
      break;
    }
    pollAndInjectLiveBudget();
    const activeDailyCap = getCurrentDailyCap();
    if (!isReplay && activeDailyCap > 0 && spentBeforeRun + totalCostUsd >= activeDailyCap) {
      hitDailyBudgetMidRun = true;
      break;
    }
    if (!isReplay && input.getOrgMonthlyBudgetStatus) {
      const orgBudget = input.getOrgMonthlyBudgetStatus();
      if (
        orgBudget.monthlyCapUsd > 0 &&
        orgBudget.spentThisMonthUsd + totalCostUsd >= orgBudget.monthlyCapUsd
      ) {
        hitDailyBudgetMidRun = true;
        break;
      }
    }
    pollAndInjectLiveNudges();
    if (!isReplay && currentMaxSteps >= 3 && stepIdx === currentMaxSteps - 2) {
      const canExtendLead =
        offers("fleet.extendTurns") &&
        leadExtensionsUsed < MAX_LEAD_EXTENSIONS &&
        currentMaxSteps < MAX_LEAD_ADAPTIVE_STEPS;
      appendUserNotice(
        messages,
        `Checkpoint approaching: wrap up any in-flight workers (${stepIdx + 1}/${currentMaxSteps}) and ${nativeTools ? "finish" : "emit a clean final JSON summary"} with observed progress and the next milestone.${canExtendLead ? " If you are actively finishing an unmet goal step and have budget headroom, you may call fleet.extendTurns first." : ""}`,
      );
    }
    const llmStartedAt = input.nowMs();
    input.onProgress?.(`Step ${stepIdx + 1}/${currentMaxSteps} · Thinking (${leadModel})`);
    const modelMessages = buildModelMessages(messages);
    const lastPrompt = modelMessages.at(-1)?.content ?? "";
    const llmRes = await invokeOrgModel(
      input.orgModel,
      { model: leadModel, estimatedMaxCostUsd: 0.08, messages: modelMessages },
      {
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        ...(apiKey ? { apiKey } : {}),
        modelOverride: leadModel,
        expectJson: true,
        ...(nativeTools ? { nativeTools } : { jsonSchema: LEAD_STEP_JSON_SCHEMA }),
      },
    );
    const llmFinishedAt = input.nowMs();
    totalCostUsd += llmRes.actualCostUsd;
    pushEvent({
      seq: nextSeq(),
      atMs: llmStartedAt,
      kind: "llm_turn",
      model: leadModel,
      durationMs: Math.max(0, llmFinishedAt - llmStartedAt),
      inputTokens: llmRes.inputTokens,
      outputTokens: llmRes.outputTokens,
      costUsd: llmRes.actualCostUsd,
      promptPreview: lastPrompt.slice(0, 8_000),
      responsePreview: llmRes.content.slice(0, 12_000),
    });

    if (stopped()) {
      pausedMidRun = true;
      break;
    }
    const step = parseRunnerStep(llmRes.content);
    if (step.type === "final") {
      if (step.parseFailed && consecutiveParseFailures < 2 && stepIdx + 1 < currentMaxSteps) {
        consecutiveParseFailures += 1;
        messages.push({ role: "assistant", content: llmRes.content.slice(0, 600) });
        messages.push({
          role: "user",
          content: nativeTools
            ? nativeToolInstructions
            : 'FORMAT ERROR: Do NOT emit XML <invoke> tags or prose. Reply with strictly ONE raw JSON object: {"type":"tool_call","tool":"<name>","args":{...},"reason":"short why"} OR {"type":"final","status":"progressed","action":"...","summary":"...","nextCheckSeconds":60}.',
        });
        continue;
      }
      finalStep = step;
      break;
    }
    consecutiveParseFailures = 0;

    messages.push({
      role: "assistant",
      content: nativeTools
        ? `Requested ${step.tool} with ${JSON.stringify(step.args)}. ${step.reason}`
        : llmRes.content,
    });
    input.onProgress?.(
      `Step ${stepIdx + 1}/${currentMaxSteps} · ${step.tool} — ${trimClean(step.reason, 64)}`,
    );
    const stepAtMs = input.nowMs();
    let observation: unknown;
    let effect: "read" | "write" = "read";

    const permitted = policy.allows(step.tool, step.args);
    if (permitted && step.tool === "fleet.extendTurns") {
      const requested = Math.floor(Number(step.args.extraSteps ?? 5));
      const reason = typeof step.args.reason === "string" ? step.args.reason.trim() : "";
      const budget = getLiveBudgetStatus();
      const budgetHeadroomOk =
        budget.dailyCapUsd === 0 || budget.spentTodayUsd < budget.dailyCapUsd * 0.92;
      if (!reason) {
        observation = {
          granted: false,
          reason: "fleet.extendTurns requires a concrete reason explaining what goal work remains.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (!events.some((e) => e.kind === "tool_call")) {
        observation = {
          granted: false,
          reason: "Execute at least one real tool call before requesting extra turns.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (
        leadExtensionsUsed >= MAX_LEAD_EXTENSIONS ||
        currentMaxSteps >= MAX_LEAD_ADAPTIVE_STEPS
      ) {
        observation = {
          granted: false,
          reason: `Lead adaptive turn ceiling reached (${currentMaxSteps}/${MAX_LEAD_ADAPTIVE_STEPS} steps, ${leadExtensionsUsed}/${MAX_LEAD_EXTENSIONS} extensions). Emit a clean checkpoint now.`,
          remainingSteps: currentMaxSteps - stepIdx - 1,
        };
      } else if (!budgetHeadroomOk) {
        observation = {
          granted: false,
          reason: "Insufficient remaining daily budget headroom (< 8% left) to extend turns.",
          remainingSteps: currentMaxSteps - stepIdx - 1,
          remainingBudgetUsd: Number(budget.remainingUsd.toFixed(2)),
        };
      } else {
        const clamped = Math.max(
          1,
          Math.min(MAX_LEAD_STEPS_PER_EXTENSION, Number.isFinite(requested) ? requested : 5),
        );
        const added = Math.min(clamped, MAX_LEAD_ADAPTIVE_STEPS - currentMaxSteps);
        currentMaxSteps += added;
        leadExtensionsUsed += 1;
        input.onProgress?.(
          `Step ${stepIdx + 1}/${currentMaxSteps} · Extended turn budget (+${added})`,
        );
        observation = {
          granted: true,
          addedSteps: added,
          newMaxSteps: currentMaxSteps,
          remainingSteps: currentMaxSteps - stepIdx - 1,
          extensionsUsed: leadExtensionsUsed,
          extensionsLeft: MAX_LEAD_EXTENSIONS - leadExtensionsUsed,
          ...(budget.dailyCapUsd > 0
            ? { remainingBudgetUsd: Number(budget.remainingUsd.toFixed(2)) }
            : {}),
        };
      }
      pushEvent({
        seq: nextSeq(),
        atMs: stepAtMs,
        kind: "tool_call",
        tool: step.tool,
        effect: "read",
        scope: "service",
        args: step.args,
        result: boundJsonValue(observation, 40, 4_000),
        durationMs: Math.max(0, input.nowMs() - stepAtMs),
        provenance: [{ path: "/", kind: "recorded" }],
      });
      messages.push({
        role: "user",
        content: `Tool result for ${step.tool}:\n${JSON.stringify(observation)}\n\nContinue toward your goal (${currentMaxSteps - stepIdx - 1} step(s) left).`,
      });
      continue;
    }

    // Text transports and replay can name unadvertised tools. Check before
    // either built-in dispatch or the external connector fallback.
    const dispatch: typeof executeBuiltInTool = permitted
      ? executeBuiltInTool
      : async () => ({
          handled: true,
          effect: "read",
          observation: {
            error: "tool_disallowed_for_agent",
            tool: step.tool,
            agent: activeAgentNode?.id,
          },
        });
    const builtIn = await dispatch(
      {
        runId: input.runId,
        crew: input.crew,
        slug,
        crewDir,
        dataDir: input.dataDir,
        goalHeadline,
        isReplay,
        hasReplayWorkspace,
        currentPlan,
        currentMemory,
        ...(input.learnedRules ? { learnedRules: input.learnedRules } : {}),
        ...(backlogSummary ? { backlogSummary } : {}),
        ...(repoSkills.length > 0 ? { repoSkills } : {}),
        harnessFiles: input.harnessFiles ?? [],
        specialistSpecs,
        ...(verifierAgentSpec ? { verifierAgentSpec } : {}),
        ...(fleetTopology ? { fleetTopology } : {}),
        ...(activeAgentNode ? { activeAgentNode } : {}),
        fleetModels,
        wiki: input.wiki,
        wikiCaller,
        ...(input.wikiLibrarian ? { wikiLibrarian: input.wikiLibrarian } : {}),
        ...(input.sandboxManager
          ? { sandboxManager: input.sandboxManager, hasRepoTools: capabilitySnapshot.hasRepoTools }
          : {}),
        ...(input.replayTransport ? { replayTransport: input.replayTransport } : {}),
        ...(readOnlyConnectors ? { readOnlyConnectors } : {}),
        orgModel: input.orgModel,
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        nowMs: input.nowMs,
        nextSeq,
        delegationDepth: 0,
        workerPool,
        deliveryTelemetry,
        isBudgetExhausted: () => {
          const cap = getCurrentDailyCap();
          return !isReplay && cap > 0 && spentBeforeRun + totalCostUsd >= cap;
        },
        getLiveBudgetStatus,
        ...(input.getCrewStatus ? { isCrewPaused: stopped } : {}),
        ...(input.getLiveNudges ? { getLiveNudges: input.getLiveNudges } : {}),
        ...(input.onProgress ? { onProgress: input.onProgress } : {}),
        addCostUsd: (usd) => {
          totalCostUsd += usd;
        },
        recordEvent: pushEvent,
        recordArtifact: (art) => authoredArtifacts.push(art),
        recordProgram: (prog) => {
          const idx = registeredPrograms.findIndex((p) => p.path === prog.path);
          if (idx >= 0) {
            registeredPrograms[idx] = prog;
          } else {
            registeredPrograms.push(prog);
          }
        },
        recordSpecialist: (entry) => spawnedSpecialists.push(entry),
      },
      step,
    );

    if (builtIn.handled) {
      effect = builtIn.effect;
      observation = builtIn.observation;
      if (step.tool === "work.upsert" && observation && typeof observation === "object") {
        const update = observation as { ok?: boolean; item?: { id?: string } };
        if (update.ok && update.item?.id) opened.add(update.item.id);
      }
    } else if (input.replayTransport) {
      const meta = (input.replayTools ?? []).find((t) => t.name === step.tool);
      effect = meta?.effect ?? "read";
      const res = await input.replayTransport.invoke({
        tool: step.tool,
        effect,
        scope: "service",
        args: step.args,
      });
      observation = boundJsonValue(res.value, 60, 8_000);
    } else {
      const entry = liveTools.get(step.tool);
      if (!entry) {
        observation = { error: "tool_unavailable", tool: step.tool };
      } else if (entry.def.effect === "read" && !entry.requireInboxApproval) {
        const invoked = await invokeLiveTool({
          def: entry.def,
          runId: input.runId,
          crew: input.crew,
          crewId: input.crew.id,
          args: step.args,
          secretVault: input.secretVault,
          nowSec: Math.floor(stepAtMs / 1000),
          teamIds: input.crew.access.sharedTeams,
        });
        const maxChars = entry.def.name === "github.getFile" ? 6_000 : 1_800;
        observation = invoked.ok
          ? boundJsonValue(invoked.result, 30, maxChars)
          : { error: invoked.error };
      } else {
        effect = "write";
        const eventSeq = seq + 1;
        let writeArgs =
          entry.def.name === "github.createPullRequest"
            ? hydratePrFilesFromSandbox(input.dataDir, input.crew.id, step.args)
            : step.args;
        if (
          entry.def.name === "github.createPullRequest" &&
          input.sandboxManager &&
          !Array.isArray(writeArgs.files)
        ) {
          const sm = input.sandboxManager;
          writeArgs = await hydratePrFilesFromRemoteSandbox(input.crew, writeArgs, (c, cmd) =>
            sm.exec(c, cmd),
          );
        }
        if (typeof writeArgs._hydrationError === "string") {
          observation = {
            error: "remote_pr_hydration_integrity_failed",
            message: writeArgs._hydrationError,
            tool: entry.def.name,
          };
        } else if (isDryRun) {
          observation = { status: "dry_run_drafted", tool: entry.def.name, args: writeArgs };
        } else {
          // Cross-session logical idempotency key (omits ephemeral runId/stepIdx so crew restarts
          // never duplicate an external write that already succeeded in a prior session).
          const { logicalOpKey, identityArgs } = deriveExternalWriteIdentity(
            entry.def.name,
            writeArgs,
          );
          const crossSessionIdempotencyKey = canonicalIdempotencyKey({
            crewId: input.crew.id,
            logicalOpKey,
            actionType: entry.def.name,
            args: identityArgs,
          });
          const priorOutbox = priorOutboxReceipt(
            input.store.getOutbox(crossSessionIdempotencyKey),
            false,
          );
          if (priorOutbox?.status === "sent") {
            observation = {
              status: "deduped_already_executed",
              idempotencyKey: crossSessionIdempotencyKey,
              tool: entry.def.name,
              cachedResult: priorOutbox.result,
            };
          } else if (priorOutbox?.status === "uncertain_reconcile") {
            observation = {
              status: "uncertain_reconcile",
              idempotencyKey: crossSessionIdempotencyKey,
              tool: entry.def.name,
              error: priorOutbox.error ?? "Prior attempt had uncertain delivery status",
            };
          } else {
            let pausedBy: string | null = null;
            if (entry.requireInboxApproval) {
              pausedBy = `Tool "${entry.def.name}" is configured as Ask Inbox and requires explicit human approval`;
            } else if (input.crew.autonomy === "propose") {
              pausedBy = "Propose mode requires approval before external writes";
            } else if (mode === "guarded") {
              const gate = await evaluateWriteGuardrails({
                crewName: input.crew.name,
                crewGoal: goalHeadline,
                guardrails: input.crew.guardrails ?? [],
                ...(input.learnedRules && input.learnedRules.length > 0
                  ? { learnedRules: input.learnedRules }
                  : {}),
                tool: entry.def.name,
                args: writeArgs,
                reason: step.reason,
                recentEvidence: collectRecentVerificationEvidence(events),
                orgModel: input.orgModel,
                ...(input.crew.modelTier ? { modelTier: input.crew.modelTier } : {}),
                ...(apiKey ? { apiKey } : {}),
                fetchImpl: input.fetchImpl,
                allowLiveCli: input.allowLiveCli,
              });
              if (gate.decision === "require_approval") {
                pausedBy = gate.trippedGuardrail ?? gate.reason;
              }
            }

            // The guardrail decision can outlive the user's permission to send.
            if (stopped()) {
              pausedMidRun = true;
              break;
            }
            const awaitingApproval = [...input.pendingWrites.values()].find(
              (pending) => pending.idempotencyKey === crossSessionIdempotencyKey,
            );
            if (awaitingApproval) {
              observation = {
                status: "queued_for_inbox",
                inboxItemId: awaitingApproval.itemId,
                tool: entry.def.name,
              };
            } else if (pausedBy) {
              const itemId = `inb_write_${slug}_${stepAtMs}_${stepIdx}`;
              const idempotencyKey = crossSessionIdempotencyKey;
              input.pendingWrites.set(itemId, {
                itemId,
                ...(deliveryItem() ? { workItemId: deliveryItem() } : {}),
                idempotencyKey,
                runId: input.runId,
                crewId: input.crew.id,
                tool: entry.def.name,
                args: writeArgs,
                createdAtMs: stepAtMs,
              });
              const lowerRule = pausedBy.toLowerCase();
              const taggedOwner = (input.orgMembers ?? []).find((m) => {
                const full = m.name.trim().toLowerCase();
                const first = full.split(/\s+/)[0] ?? "";
                return (
                  (full && lowerRule.includes(`@${full}`)) ||
                  (first.length >= 2 && lowerRule.includes(`@${first}`))
                );
              });
              const targetAssignee = taggedOwner ?? input.assignee;
              const target = describeWriteTarget(entry.def.name, writeArgs);
              const brief = await composeInboxBrief({
                category: "approval",
                crewName: input.crew.name,
                crewGoal: goalHeadline,
                rawTitle: `Approve ${entry.def.name} on ${target}`,
                rawContext: step.reason,
                pausedBy,
                toolCall: { tool: entry.def.name, args: writeArgs },
                orgModel: input.orgModel,
                ...(apiKey ? { apiKey } : {}),
                fetchImpl: input.fetchImpl,
                allowLiveCli: input.allowLiveCli,
              });
              createdInboxItems.push({
                id: itemId,
                crewId: input.crew.id,
                crewName: input.crew.name,
                category: "approval",
                assignedTo: targetAssignee.name,
                assignedRole: targetAssignee.role,
                title: brief.title,
                summary: brief.summary,
                contextEntity: target,
                proposedAction: brief.proposedAction,
                confidence: 0.85,
                createdAt: "just now",
                status: "open",
                pausedBy,
                sourceSessionId: input.runId,
                sourceEventSeq: eventSeq,
                ...(brief.previewDiff ? { previewDiff: brief.previewDiff } : {}),
              });
              observation = {
                status: "queued_for_inbox",
                inboxItemId: itemId,
                tool: entry.def.name,
                pausedBy,
              };
            } else if (
              getCurrentDailyCap() > 0 &&
              spentBeforeRun + totalCostUsd >= getCurrentDailyCap()
            ) {
              observation = { error: "daily_budget_exceeded", tool: entry.def.name };
            } else {
              const receipt = await executeLiveWrite({
                def: entry.def,
                runId: input.runId,
                crew: input.crew,
                crewId: input.crew.id,
                args: writeArgs,
                secretVault: input.secretVault,
                store: input.store,
                idempotencyKey: crossSessionIdempotencyKey,
                stepKey: `step_${stepIdx}`,
                nowMs: input.nowMs,
                teamIds: input.crew.access.sharedTeams,
              });
              if (receipt.status !== "sent") {
                observation = { ...receipt, tool: entry.def.name };
              } else if (receipt.deduped) {
                observation = {
                  status: "deduped_already_executed",
                  idempotencyKey: receipt.idempotencyKey,
                  tool: entry.def.name,
                  cachedResult: receipt.result,
                };
              } else {
                deliveryTelemetry.externalDeliveries += 1;
                observation = receipt.result;
                const deliveredId = deliveryItem();
                if (deliveredId) {
                  recordSentDelivery(
                    crewDir,
                    deliveredId,
                    entry.def.name,
                    writeArgs,
                    observation,
                    crossSessionIdempotencyKey,
                    stepAtMs,
                  );
                }
              }
            }
          }
        }
      }
    }

    const toolFinishedAt = input.nowMs();
    review?.inspect(step.tool, effect, observation);
    pushEvent({
      seq: nextSeq(),
      atMs: stepAtMs,
      kind: "tool_call",
      tool: step.tool,
      effect,
      scope: "service",
      args: step.args,
      result: observation,
      durationMs: Math.max(0, toolFinishedAt - stepAtMs),
      provenance: [{ path: "/", kind: "recorded" }],
    });
    const remainingSteps = currentMaxSteps - (stepIdx + 1);
    const liveCapForTag = getCurrentDailyCap();
    const budgetTag =
      !isReplay && liveCapForTag > 0
        ? ` · $${(spentBeforeRun + totalCostUsd).toFixed(2)}/$${liveCapForTag.toFixed(0)} daily budget`
        : "";
    const checkpointObj =
      typeof observation === "object" &&
      observation !== null &&
      "_deliveryCheckpoint" in (observation as Record<string, unknown>)
        ? ((observation as Record<string, unknown>)._deliveryCheckpoint as { guidance?: string })
        : undefined;
    const deliveryCheckpointHint = checkpointObj?.guidance
      ? ` [ACTION CHECKPOINT: ${checkpointObj.guidance}]`
      : "";
    const stepHint =
      remainingSteps === 0
        ? " [Checkpoint segment reached — wrap up next; work resumes automatically in 5s if daily budget remains.]"
        : remainingSteps <= 2
          ? ` [Step ${stepIdx + 1}/${currentMaxSteps}${budgetTag} — checkpoint approaching; save durable findings with your available tools, call fleet.extendTurns if actively finishing an unmet goal, or ${nativeTools ? "finish" : "return final JSON"}.]`
          : ` [Step ${stepIdx + 1}/${currentMaxSteps}${budgetTag}]${deliveryCheckpointHint}`;
    const drainedBg = workerPool.drainCompleted();
    const activeBg = workerPool.activeHandles();
    const bgNotice =
      drainedBg.length > 0
        ? `\n[Background workers just completed (${drainedBg.length})]: ${JSON.stringify(boundJsonValue(drainedBg, 20, 6_000))}`
        : "";
    const activeBgTag =
      activeBg.length > 0
        ? ` · ${activeBg.length} background worker(s) running (${activeBg.map((w) => w.role).join(", ")})`
        : "";
    messages.push({
      role: "user",
      content: `Tool result (${step.tool}): ${JSON.stringify(observation)}${stepHint}${activeBgTag}${bgNotice}${nativeTools ? "" : "\nRespond with strictly ONE tool_call JSON or final JSON."}`,
    });
  }

  // Ensure any still-running async background workers settle cleanly before ending the segment.
  if (workerPool.activeHandles().length > 0) {
    await workerPool.awaitWorkers({ mode: "all" });
  }

  const hitCheckpointLimit = !finalStep && !hitDailyBudgetMidRun && !pausedMidRun;

  if (!finalStep && !hitDailyBudgetMidRun && !pausedMidRun) {
    messages.push({
      role: "user",
      content: isReplay
        ? 'Replay step budget reached. Do NOT call another tool. Reply with strictly ONE valid "final" JSON object summarizing your decision and outcome.'
        : 'Checkpoint segment complete — you will automatically resume in 5 seconds if work remains. Do NOT call another tool. Reply with strictly ONE valid "final" JSON object summarizing what you accomplished in this segment, overallProgress, nextMilestone, and any kpiReadings you directly measured.',
    });
    // The checkpoint is a text-only summary, with no native tools registered.
    if (nativeTools) messages[0] = { role: "system", content: systemPrompt };
    const wrapStart = input.nowMs();
    const wrapRes = await invokeOrgModel(
      input.orgModel,
      { model: leadModel, messages: buildModelMessages(messages), estimatedMaxCostUsd: 0.04 },
      {
        ...(apiKey ? { apiKey } : {}),
        fetchImpl: input.fetchImpl,
        allowLiveCli: input.allowLiveCli,
        modelOverride: leadModel,
      },
    );
    const wrapEnd = input.nowMs();
    totalCostUsd += wrapRes.actualCostUsd;
    pushEvent({
      seq: nextSeq(),
      atMs: wrapStart,
      kind: "llm_turn",
      model: `${leadModel} · wrap-up`,
      durationMs: Math.max(0, wrapEnd - wrapStart),
      inputTokens: wrapRes.inputTokens,
      outputTokens: wrapRes.outputTokens,
      costUsd: wrapRes.actualCostUsd,
      promptPreview: "Checkpoint summary",
      responsePreview: wrapRes.content.slice(0, 12_000),
    });
    const parsedWrap = parseRunnerStep(wrapRes.content);
    if (parsedWrap.type === "final") {
      finalStep = parsedWrap;
    }
  }

  // A final answer is a report, never a write. Shared notes change only through
  // tool calls. Interrupted runs already have a durable trace and work item.
  const finishedAt = input.nowMs();
  const validFinal = finalStep && !finalStep.parseFailed ? finalStep : null;
  const action =
    validFinal?.action ??
    (pausedMidRun
      ? "paused_by_user"
      : hitDailyBudgetMidRun
        ? "checkpoint_daily_budget"
        : "complete_tool_steps");
  let summary =
    validFinal?.summary ??
    (finalStep?.parseFailed
      ? "Cycle paused after malformed model output; retrying on next tick."
      : pausedMidRun
        ? "Paused mid-run by user; progress checkpointed."
        : hitDailyBudgetMidRun
          ? `Paused mid-run at $${getCurrentDailyCap().toFixed(0)}/day spend cap (progress recorded in the trace).`
          : createdInboxItems.length > 0
            ? `Queued ${createdInboxItems.length} external write(s) for Inbox approval.`
            : "Completed continuous crew cycle.");
  const status = validFinal?.status ?? "progressed";
  const nextCheckSeconds =
    hitDailyBudgetMidRun || pausedMidRun
      ? 300
      : hitCheckpointLimit && status === "progressed" && createdInboxItems.length === 0
        ? 5
        : (finalStep?.nextCheckSeconds ?? (status === "needs_human_input" ? 300 : 90));
  const llmTurns = events.filter((e) => e.kind === "llm_turn").length;
  const plane: "script" | "agent" = llmTurns === 0 ? "script" : "agent";

  if (!isReplay && status === "needs_human_input") {
    const brief = await composeInboxBrief({
      category: "known_unknown",
      crewName: input.crew.name,
      crewGoal: goalHeadline,
      rawTitle: action,
      rawContext: finalStep?.inboxQuestion || summary,
      orgModel: input.orgModel,
      ...(apiKey ? { apiKey } : {}),
      fetchImpl: input.fetchImpl,
      allowLiveCli: input.allowLiveCli,
    });
    createdInboxItems.push({
      id: `inb_${slug}_${finishedAt}`,
      crewId: input.crew.id,
      crewName: input.crew.name,
      category: "known_unknown",
      assignedTo: input.assignee.name,
      assignedRole: input.assignee.role,
      title: brief.title,
      summary: brief.summary,
      contextEntity: input.crew.goal?.kpiLabel ?? input.crew.name,
      proposedAction: brief.proposedAction,
      confidence: 0.55,
      createdAt: "just now",
      status: "open",
      sourceSessionId: input.runId,
    });
  }

  let reviewFailed = false;
  if (review && activeAgentNode && focus && validFinal?.status === "progressed") {
    const inspected = review.finish();
    const sameOwner =
      focus.ownerRole === activeAgentNode.id || focus.ownerRole === activeAgentNode.name;
    const changed =
      readBacklog(crewDir).find((i) => i.id === focus.id)?.revision !== focus.revision;
    const missed = focus.deliveryReceipts.some(
      (r) => r.kind === "workspace_file" && !inspected.verifiedScopes.includes(r.target),
    );
    const failure = missed
      ? "The submitted output was not inspected."
      : changed
        ? "Work changed during review."
        : sameOwner
          ? "The owner cannot independently verify their own work."
          : !validFinal.verdict
            ? "No verdict returned."
            : inspected.error;
    reviewFailed = Boolean(failure) || validFinal.verdict === "fail";
    if (failure) summary = `Verification rejected: ${failure}`;
    if (!changed)
      recordWorkVerification(
        crewDir,
        {
          id: focus.id,
          verifier: activeAgentNode.id,
          verdict: reviewFailed ? "fail" : "pass",
          summary,
          provenance: isReplay ? "replayed" : "recorded",
          revisionFingerprint: inspected.revisionFingerprint,
          verifiedScopes: inspected.verifiedScopes,
        },
        finishedAt,
      );
  }
  const nextStep =
    finalStep?.nextMilestone ??
    (canUseWorkspaceDisk ? extractNextStepFromPlan(readCrewPlan(crewDir)) : undefined);

  const hadToolError = events.some((e) => e.kind === "tool_call" && toolResultFailed(e.result));

  pushEvent({
    seq: nextSeq(),
    atMs: finishedAt,
    kind: "decision",
    plane,
    summary,
    outcome: isDryRun
      ? "Drafted in dry run"
      : pausedMidRun
        ? "Paused by user"
        : createdInboxItems.length > 0
          ? "Waiting on human in Inbox"
          : reviewFailed
            ? "Verification failed"
            : hadToolError
              ? "Completed with tool error"
              : status === "blocked"
                ? "Blocked"
                : status === "waiting"
                  ? "Waiting"
                  : "Completed run",
  });

  const hadToolCall = events.some((e) => e.kind === "tool_call");
  const groundedReadings =
    isReplay || isDryRun ? undefined : measuredReadings(events, validFinal?.kpiReadings);

  const passed =
    Boolean(finalStep) &&
    !finalStep?.parseFailed &&
    status === "progressed" &&
    !hadToolError &&
    !reviewFailed &&
    (isReplay || hadToolCall);

  const recentOutcomes = isReplay
    ? []
    : readOutcomeLog(crewDir, 12).filter(
        (o) =>
          o.atMs <= finishedAt &&
          finishedAt - o.atMs <= 7 * 24 * 60 * 60 * 1000 &&
          ((o.backlogItemId && o.backlogItemId === focus?.id) ||
            (o.entityKey && o.entityKey === (focus?.entityKey ?? input.trigger?.entityKey)) ||
            (o.prUrl && o.prUrl === focus?.prUrl)),
      );
  const positiveFeedbackCount = recentOutcomes.filter((o) => o.kind === "pr_merged").length;
  const negativeFeedbackCount = recentOutcomes.filter(
    (o) =>
      o.kind === "inbox_rejected" ||
      o.kind === "steering_correction" ||
      o.kind === "pr_closed_unmerged",
  ).length;

  const scoreSignals = extractRunScoreSignalsFromEvents({
    events,
    validFinal: Boolean(finalStep && !finalStep.parseFailed),
    status,
    isReplay,
    groundedKpiReadings: groundedReadings ? Object.keys(groundedReadings).length : 0,
    authoredArtifactCount: authoredArtifacts.length,
    positiveFeedbackCount,
    negativeFeedbackCount,
  });
  const scoreResult = computeRunOutcomeScore(scoreSignals);

  return {
    session: {
      sessionId: input.runId,
      crewId: input.crew.id,
      configVersion: input.crew.harnessVersion,
      startedAtMs: startedAt,
      mode: isReplay ? "replay" : "live",
      scope: "service",
      ...(activeAgentNode ? { activeAgentId: activeAgentNode.id } : {}),
      ...(focus ? { workItemId: focus.id } : {}),
      harnessPaths: [
        ...new Set([
          ...(leadAgentSpec ? [leadAgentSpec.path] : []),
          ...activeFiles.map((f) => f.path),
          ...events.flatMap((e) =>
            e.kind !== "tool_call"
              ? []
              : e.tool.startsWith("program:")
                ? [e.tool.slice(8)]
                : (e.tool === "sandbox.runCode" || e.tool === "workspace.readFile") &&
                    typeof e.args.path === "string"
                  ? [e.args.path]
                  : [],
          ),
        ]),
      ],
      events,
      outcome: {
        passed,
        primaryScore: scoreResult.score,
        counterMetric: 0,
        summary,
        scoreBreakdown: scoreResult.breakdown,
        outcomeAxes: scoreResult.axes,
        scoreLabel: scoreResult.label,
        ...(groundedReadings ? { kpiReadings: groundedReadings } : {}),
      },
    },
    action,
    summary,
    ...(validFinal?.overallProgress ? { overallProgress: validFinal.overallProgress } : {}),
    status,
    costUsd: Number(totalCostUsd.toFixed(6)),
    nextCheckSeconds,
    authoredArtifacts,
    ...(registeredPrograms.length > 0 ? { registeredPrograms } : {}),
    createdInboxItems,
    plane,
    ...(nextStep ? { nextStep } : {}),
    ...(spawnedSpecialists.length > 0 ? { spawnedSpecialists } : {}),
  };
}
