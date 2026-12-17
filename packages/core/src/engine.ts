import { evaluatePromotionGate, findUniqueMetaProposal, livePromotionPolicy } from "./replay.js";
import {
  type AccountActionType,
  type AutonomyTier,
  type Crew,
  type CrewDomain,
  type HorizonWorkbenchState,
  type SessionThread,
  type ThreadScope,
  memberTeams,
} from "./types.js";

function nowStamp(): string {
  return new Date().toISOString().slice(11, 19);
}

export function assignCrewToSandbox(
  state: HorizonWorkbenchState,
  crewId: string,
  targetPoolId: string,
): HorizonWorkbenchState {
  const crew = state.crews.find((c) => c.id === crewId);
  const targetPool = state.sandboxPools.find((p) => p.id === targetPoolId);
  if (!crew || !targetPool || crew.sandboxPoolId === targetPoolId) {
    return state;
  }

  const previousPoolId = crew.sandboxPoolId;
  const updatedCrews = state.crews.map((c) =>
    c.id === crewId ? { ...c, sandboxPoolId: targetPoolId } : c,
  );

  const updatedPools = state.sandboxPools.map((pool) => {
    if (pool.id === previousPoolId) {
      return { ...pool, capacityUsed: Math.max(0, pool.capacityUsed - 1) };
    }
    if (pool.id === targetPoolId) {
      return { ...pool, capacityUsed: Math.min(pool.capacityMax, pool.capacityUsed + 1) };
    }
    return pool;
  });

  const busEvent = {
    id: `evt_${Date.now()}`,
    timestamp: nowStamp(),
    topic: "runtime.sandbox.reassigned",
    sourcePrincipal: "user/builder",
    targetScope: targetPool.id,
    boundaryStatus: "allowed" as const,
    summary: `Moved ${crew.name} to ${targetPool.name} (${targetPool.isolation})`,
    payloadPreview: JSON.stringify({ crewId, from: previousPoolId, to: targetPoolId }),
  };

  return {
    ...state,
    crews: updatedCrews,
    sandboxPools: updatedPools,
    busEvents: [busEvent, ...state.busEvents],
  };
}

export interface InboxResolutionInput {
  readonly itemId: string;
  readonly decision?: "approve" | "reject";
  readonly resolutionNote: string;
  readonly crystallizeToMemory: boolean;
  readonly addToEvalSuite: boolean;
}

export function resolveInboxItem(
  state: HorizonWorkbenchState,
  input: InboxResolutionInput,
): HorizonWorkbenchState {
  const target = state.inbox.find((item) => item.id === input.itemId);
  if (!target || target.status === "resolved") {
    return state;
  }

  const crystallizedRule = input.crystallizeToMemory
    ? `${target.contextEntity}: ${input.resolutionNote}`
    : undefined;

  const updatedInbox = state.inbox.map((item) =>
    item.id === input.itemId
      ? {
          ...item,
          status: "resolved" as const,
          resolutionNote: input.resolutionNote,
          ...(crystallizedRule ? { crystallizedRule } : {}),
        }
      : item,
  );

  const nextProceduralMemory = input.crystallizeToMemory
    ? [
        {
          id: `rule_${Date.now()}`,
          crewName: target.crewName,
          scope: "shared-org" as const,
          rule: input.resolutionNote,
          source: `Inbox resolution (${target.assignedTo})`,
          evalLinked: input.addToEvalSuite,
        },
        ...state.proceduralMemory,
      ]
    : state.proceduralMemory;

  const nextDecision = {
    id: `dec_${Date.now()}`,
    timestamp: nowStamp(),
    crewName: target.crewName,
    entityName: target.contextEntity,
    actor: `${target.assignedTo} (${target.assignedRole})`,
    executionPlane: "human-inbox" as const,
    decision: input.resolutionNote,
    rationale: `Resolved ${target.category} via Human Inbox`,
    outcome: input.addToEvalSuite
      ? "Crystallized into Procedural Memory + Regression Eval"
      : "Unblocked crew execution",
  };

  const nextEvent = {
    id: `evt_${Date.now()}`,
    timestamp: nowStamp(),
    topic: "inbox.item.resolved",
    sourcePrincipal: `user/${target.assignedTo.toLowerCase().replaceAll(" ", ".")}`,
    targetScope: target.crewId,
    boundaryStatus: "allowed" as const,
    summary: `Cleared Inbox item "${target.title}"${input.crystallizeToMemory ? " -> updated Procedural Memory" : ""}`,
    payloadPreview: JSON.stringify({
      itemId: target.id,
      crystallized: input.crystallizeToMemory,
      evalLinked: input.addToEvalSuite,
    }),
  };

  return {
    ...state,
    inbox: updatedInbox,
    proceduralMemory: nextProceduralMemory,
    decisionLedger: [nextDecision, ...state.decisionLedger],
    busEvents: [nextEvent, ...state.busEvents],
  };
}

export interface RefiningCorrectionInput {
  readonly scenarioId: string;
  readonly actionType: AccountActionType;
  readonly executionCopy: string;
  readonly correctionNote: string;
}

export function applyRefiningCorrection(
  state: HorizonWorkbenchState,
  input: RefiningCorrectionInput,
): HorizonWorkbenchState {
  const scenario = state.refiningScenarios.find((s) => s.id === input.scenarioId);
  if (!scenario) {
    return state;
  }

  const changed =
    scenario.proposedActionType !== input.actionType ||
    scenario.proposedExecution !== input.executionCopy;

  const updatedScenarios = state.refiningScenarios.map((s) =>
    s.id === input.scenarioId
      ? {
          ...s,
          proposedActionType: input.actionType,
          proposedExecution: input.executionCopy,
          status: changed ? ("corrected" as const) : ("verified" as const),
          correctionNote: input.correctionNote,
        }
      : s,
  );

  const crew = state.crews.find((c) => c.id === scenario.crewId);
  const crewName = crew?.name ?? "Account Management Crew";

  const nextProcedural = changed
    ? [
        {
          id: `rule_ref_${Date.now()}`,
          crewName,
          scope: "shared-org" as const,
          rule: `[Refining Sim] ${scenario.title}: use ${input.actionType} — ${input.correctionNote}`,
          source: "Refining Action-Space Simulator",
          evalLinked: true,
        },
        ...state.proceduralMemory,
      ]
    : state.proceduralMemory;

  const nextEvent = {
    id: `evt_${Date.now()}`,
    timestamp: nowStamp(),
    topic: "refine.scenario.compiled",
    sourcePrincipal: "user/builder",
    targetScope: scenario.crewId,
    boundaryStatus: "allowed" as const,
    summary: changed
      ? `Corrected action & phrasing on "${scenario.title}" -> compiled regression eval`
      : `Verified simulated scenario "${scenario.title}"`,
    payloadPreview: JSON.stringify({
      scenarioId: scenario.id,
      actionType: input.actionType,
      changed,
    }),
  };

  return {
    ...state,
    refiningScenarios: updatedScenarios,
    proceduralMemory: nextProcedural,
    busEvents: [nextEvent, ...state.busEvents],
  };
}

export function answerKnownUnknown(
  state: HorizonWorkbenchState,
  unknownId: string,
  answer: string,
): HorizonWorkbenchState {
  const target = state.knownUnknowns.find((u) => u.id === unknownId);
  if (!target || !answer.trim()) {
    return state;
  }

  const crew = state.crews.find((c) => c.id === target.crewId);
  const crewName = crew?.name ?? target.crewId;

  return {
    ...state,
    knownUnknowns: state.knownUnknowns.map((u) =>
      u.id === unknownId ? { ...u, status: "answered" as const, answer: answer.trim() } : u,
    ),
    proceduralMemory: [
      {
        id: `rule_ku_${Date.now()}`,
        crewName,
        scope: "shared-org",
        rule: `${target.topic}: ${answer.trim()}`,
        source: "Bootstrapping Known Unknowns Elicitation",
        evalLinked: true,
      },
      ...state.proceduralMemory,
    ],
    busEvents: [
      {
        id: `evt_${Date.now()}`,
        timestamp: nowStamp(),
        topic: "bootstrap.unknown.resolved",
        sourcePrincipal: "user/builder",
        targetScope: target.crewId,
        boundaryStatus: "allowed",
        summary: `Captured tacit preference for "${target.topic}" into Procedural Memory`,
        payloadPreview: JSON.stringify({ unknownId, topic: target.topic }),
      },
      ...state.busEvents,
    ],
  };
}

export function promoteMetaPatch(
  state: HorizonWorkbenchState,
  proposalId: string,
  approval: "automatic" | "human" = "automatic",
): HorizonWorkbenchState {
  const proposal = findUniqueMetaProposal(state, proposalId);
  const crew = state.crews.find((c) => c.id === proposal?.crewId);
  const verdict = proposal?.replayVerdict;
  if (
    !proposal ||
    !crew ||
    !verdict ||
    !proposal.targetKind ||
    proposal.status !== (approval === "human" ? "needs_review" : "ready_to_promote") ||
    (approval === "human" && proposal.gateDecision?.outcome !== "route_to_inbox") ||
    proposal.baseVersion !== crew.harnessVersion ||
    !proposal.candidateVersion ||
    proposal.candidateVersion === proposal.baseVersion ||
    verdict.proposalId !== proposal.id ||
    verdict.configVersion !== proposal.candidateVersion
  ) {
    return state;
  }

  // Recheck persisted proposals too. Older versions asked for permission before
  // checking replay quality, so an open Inbox item alone is insufficient.
  const decision = evaluatePromotionGate(
    {
      id: proposal.id,
      targetKind: proposal.targetKind,
      targetPath: proposal.targetPath,
      version: proposal.candidateVersion,
      summary: proposal.title,
    },
    verdict,
    livePromotionPolicy,
  );
  if (
    decision.outcome === "revise" ||
    (approval === "automatic" &&
      (decision.outcome !== "promote" || proposal.gateDecision?.outcome !== "promote"))
  ) {
    return state;
  }
  const nextVersion = proposal.candidateVersion;
  const updatedProposals = state.metaProposals.map((p) =>
    p.id === proposalId ? { ...p, status: "promoted" as const } : p,
  );

  const updatedCrews = state.crews.map((crew) => {
    if (crew.id !== proposal.crewId) {
      return crew;
    }
    // Replay savings are projections. Only observed impact belongs in crew metrics.
    return { ...crew, harnessVersion: nextVersion };
  });

  const nextEvent = {
    id: `evt_${Date.now()}`,
    timestamp: nowStamp(),
    topic: "meta.patch.promoted",
    sourcePrincipal: `meta/${proposal.metaAgentKind}`,
    targetScope: proposal.crewId,
    boundaryStatus: "allowed" as const,
    summary: `Promoted "${proposal.title}" (${proposal.simPassRate}% sim pass, ${proposal.metricImpact})`,
    payloadPreview: JSON.stringify({
      proposalId: proposal.id,
      targetPath: proposal.targetPath,
      costDeltaMonthlyUsd: proposal.costDeltaMonthlyUsd,
    }),
  };

  return {
    ...state,
    metaProposals: updatedProposals,
    crews: updatedCrews,
    busEvents: [nextEvent, ...state.busEvents],
  };
}

export function evaluateInterCrewBoundary(
  state: HorizonWorkbenchState,
  fromCrewId: string,
  toCrewId: string,
  topic: string,
  containsPrivateMemoryQuery: boolean,
): { readonly allowed: boolean; readonly reason: string } {
  if (containsPrivateMemoryQuery) {
    return {
      allowed: false,
      reason: "Blocked context extraction attempt across crew trust boundary.",
    };
  }
  const sourceCrew = state.crews.find((c) => c.id === fromCrewId);
  const contract = sourceCrew?.collaborations.find(
    (col) => col.peerCrewId === toCrewId && col.allowedTopics.includes(topic),
  );
  if (!contract) {
    return {
      allowed: false,
      reason: `No active collaboration contract allowing topic "${topic}" from ${fromCrewId} to ${toCrewId}.`,
    };
  }
  return {
    allowed: true,
    reason: `Verified against contract ${contract.contractSchema}.`,
  };
}

export function visibleThreads(
  state: HorizonWorkbenchState,
  viewerId: string,
): readonly SessionThread[] {
  return state.threads.filter((t) => t.scope === "shared" || t.ownerId === viewerId);
}

export interface StartThreadInput {
  readonly threadId: string;
  readonly crewId: string;
  readonly ownerId: string;
  readonly scope: ThreadScope;
  readonly title: string;
}

export function startThread(
  state: HorizonWorkbenchState,
  input: StartThreadInput,
): HorizonWorkbenchState {
  const owner = state.orgMembers.find((m) => m.id === input.ownerId);
  if (!owner || state.threads.some((t) => t.id === input.threadId)) {
    return state;
  }

  const thread: SessionThread = {
    id: input.threadId,
    crewId: input.crewId,
    title: input.title.trim() || "New thread",
    scope: input.scope,
    ownerId: owner.id,
    updatedAt: "now",
    messages: [],
  };

  return {
    ...state,
    threads: [thread, ...state.threads],
    busEvents: [
      {
        id: `evt_${Date.now()}`,
        timestamp: nowStamp(),
        topic: "subsession.thread.started",
        sourcePrincipal: `user/${owner.name.toLowerCase().replaceAll(" ", ".")}`,
        targetScope: input.scope === "personal" ? `user/${owner.id}` : input.crewId,
        boundaryStatus: "allowed",
        summary: `Started ${input.scope} thread "${thread.title}"`,
        payloadPreview: JSON.stringify({ threadId: thread.id, scope: input.scope }),
      },
      ...state.busEvents,
    ],
  };
}

export function appendThreadMessage(
  state: HorizonWorkbenchState,
  threadId: string,
  authorId: string,
  text: string,
): HorizonWorkbenchState {
  const thread = state.threads.find((t) => t.id === threadId);
  const author = state.orgMembers.find((m) => m.id === authorId);
  if (!thread || !author || !text.trim()) {
    return state;
  }
  if (thread.scope === "personal" && thread.ownerId !== authorId) {
    return state;
  }

  const message = {
    id: `msg_${Date.now()}`,
    author: "user" as const,
    authorName: author.name,
    text: text.trim(),
    at: "now",
  };

  return {
    ...state,
    threads: state.threads.map((t) =>
      t.id === threadId ? { ...t, updatedAt: "now", messages: [...t.messages, message] } : t,
    ),
  };
}

export interface CreateCrewInput {
  readonly crewId: string;
  readonly name: string;
  readonly summary: string;
  readonly domain: CrewDomain;
  readonly autonomy: AutonomyTier;
  readonly sandboxPoolId?: string;
  readonly ownerId: string;
  readonly responsibilities?: readonly CrewResponsibilityDraft[];
  readonly serviceConnectors?: readonly string[];
  readonly memberIds?: readonly string[];
}

export interface CrewResponsibilityDraft {
  readonly title: string;
  readonly outcome: string;
  readonly metricLabel: string;
  readonly target: string;
}

export function createCrew(
  state: HorizonWorkbenchState,
  input: CreateCrewInput,
): HorizonWorkbenchState {
  const name = input.name.trim();
  const owner = state.orgMembers.find((m) => m.id === input.ownerId);
  const poolId = input.sandboxPoolId ?? state.defaultSandboxPoolId;
  const pool = state.sandboxPools.find((p) => p.id === poolId);
  if (!name || !owner || !pool || pool.capacityUsed >= pool.capacityMax) {
    return state;
  }
  if (
    state.crews.some((c) => c.id === input.crewId || c.name.toLowerCase() === name.toLowerCase())
  ) {
    return state;
  }

  const uniqueMemberIds = [
    ...new Set((input.memberIds ?? []).filter((id) => id.trim() && id !== owner.id)),
  ];
  const sharedTeams: string[] = [];
  const seenTeams = new Set<string>();
  for (const m of state.orgMembers) {
    if (m.id !== owner.id && !uniqueMemberIds.includes(m.id)) {
      continue;
    }
    for (const team of memberTeams(m)) {
      const key = team.toLowerCase();
      if (!seenTeams.has(key)) {
        seenTeams.add(key);
        sharedTeams.push(team);
      }
    }
  }

  const crew: Crew = {
    id: input.crewId,
    name,
    domain: input.domain,
    summary: input.summary.trim(),
    autonomy: input.autonomy,
    sandboxPoolId: pool.id,
    harnessVersion: "v0.1.0",
    monthlySavingsUsd: 0,
    evalPassRate: 0,
    codeShareHistory: [0],
    ownerId: owner.id,
    ...(uniqueMemberIds.length > 0 ? { collaboratorIds: uniqueMemberIds } : {}),
    responsibilities: (input.responsibilities ?? [])
      .filter((r) => r.title.trim())
      .map((r, i) => ({
        id: `${input.crewId}/resp-${i + 1}`,
        title: r.title.trim(),
        outcome: r.outcome.trim(),
        deterministicRatio: 0,
        metrics: r.metricLabel.trim()
          ? [
              {
                id: `${input.crewId}/metric-${i + 1}`,
                label: r.metricLabel.trim(),
                current: "—",
                target: r.target.trim(),
                delta: "no data yet",
                status: "watch" as const,
              },
            ]
          : [],
      })),
    access: {
      owner: `${owner.name} (${owner.role})`,
      sharedTeams,
      activeUsers: 1 + uniqueMemberIds.length,
      surfaces: ["Web"],
      serviceConnectors: [...(input.serviceConnectors ?? [])],
      personalConnectors: [],
      personalToSharedPolicy: "deny",
    },
    collaborations: [],
  };

  return {
    ...state,
    crews: [...state.crews, crew],
    sandboxPools: state.sandboxPools.map((p) =>
      p.id === pool.id ? { ...p, capacityUsed: p.capacityUsed + 1 } : p,
    ),
    busEvents: [
      {
        id: `evt_${Date.now()}`,
        timestamp: nowStamp(),
        topic: "crew.created",
        sourcePrincipal: `user/${owner.name.toLowerCase().replaceAll(" ", ".")}`,
        targetScope: crew.id,
        boundaryStatus: "allowed",
        summary: `Created ${name} on ${pool.name} in ${input.autonomy} mode`,
        payloadPreview: JSON.stringify({
          crewId: crew.id,
          pool: pool.id,
          autonomy: input.autonomy,
        }),
      },
      ...state.busEvents,
    ],
  };
}
