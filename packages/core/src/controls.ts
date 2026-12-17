import { findUniqueMetaProposal } from "./replay.js";
import {
  type AutonomyTier,
  type Crew,
  type CrewAccessConfig,
  type CrewDevEnvironment,
  type CrewMode,
  type CrewModelTier,
  type CrewStatus,
  type GlobalBusEvent,
  type HorizonWorkbenchState,
  type OrgMember,
  type RefiningScenario,
  memberTeams,
} from "./types.js";

function busEvent(topic: string, crewId: string, summary: string, payload: object): GlobalBusEvent {
  return {
    id: `evt_${Date.now()}_${topic}`,
    timestamp: new Date().toISOString().slice(11, 19),
    topic,
    sourcePrincipal: "user/builder",
    targetScope: crewId,
    boundaryStatus: "allowed",
    summary,
    payloadPreview: JSON.stringify(payload),
  };
}

function withCrew(
  state: HorizonWorkbenchState,
  crewId: string,
  change: (crew: Crew) => Crew,
  event: (crew: Crew) => GlobalBusEvent,
): HorizonWorkbenchState {
  const crew = state.crews.find((c) => c.id === crewId);
  if (!crew) {
    return state;
  }
  const next = change(crew);
  if (next === crew) {
    return state;
  }
  return {
    ...state,
    crews: state.crews.map((c) => (c.id === crewId ? next : c)),
    busEvents: [event(crew), ...state.busEvents],
  };
}

export function crewStatus(crew: Crew): CrewStatus {
  return crew.status ?? "active";
}

export function crewMode(crew: Crew): CrewMode {
  if (crewStatus(crew) === "dry_run" || crew.autonomy === "shadow") {
    return "dry_run";
  }
  return crew.autonomy === "autonomous" ? "full_auto" : "guarded";
}

export function crewCodeShare(crew: Crew): number {
  const latest = crew.codeShareHistory?.at(-1);
  if (latest !== undefined) {
    return latest;
  }
  const ratios = crew.responsibilities.map((r) => r.deterministicRatio);
  return ratios.length ? Math.round(ratios.reduce((a, b) => a + b, 0) / ratios.length) : 0;
}

export function normalizeChannelTag(raw: string): string {
  const clean = raw.trim().replace(/\s+/g, " ");
  if (!clean) {
    return "";
  }
  if (clean.startsWith("#")) {
    const rest = clean.replace(/^#+/, "").trim();
    return rest ? `#${rest}` : "";
  }
  return clean.includes(" ") ? clean : `#${clean}`;
}

export function normalizeChannelList(channels: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of channels) {
    const normalized = normalizeChannelTag(raw);
    if (!normalized) {
      continue;
    }
    const key = normalized.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(normalized);
    }
  }
  return out;
}

export function normalizeCollaboratorIds(
  collaboratorIds: readonly string[],
  ownerId?: string,
): readonly string[] {
  const ownerClean = ownerId?.trim() ?? "";
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of collaboratorIds) {
    const clean = raw.trim();
    if (!clean || clean === ownerClean || seen.has(clean)) {
      continue;
    }
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

export function deriveCrewSharedTeams(
  members: readonly Pick<OrgMember, "id" | "team" | "teams">[],
  ownerId?: string,
  collaboratorIds?: readonly string[],
  explicitTeams?: readonly string[],
): readonly string[] {
  const memberSet = new Set<string>();
  if (ownerId?.trim()) {
    memberSet.add(ownerId.trim());
  }
  for (const id of collaboratorIds ?? []) {
    const clean = id.trim();
    if (clean) {
      memberSet.add(clean);
    }
  }
  const seen = new Set<string>();
  const out: string[] = [];
  const pushTeam = (raw: string) => {
    const clean = raw.trim();
    if (!clean) {
      return;
    }
    const key = clean.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  };
  for (const member of members) {
    if (memberSet.has(member.id)) {
      for (const team of memberTeams(member)) {
        pushTeam(team);
      }
    }
  }
  for (const team of explicitTeams ?? []) {
    pushTeam(team);
  }
  return out;
}

export interface CrewSettingsPatch {
  readonly status?: CrewStatus;
  readonly autonomy?: AutonomyTier;
  readonly modelTier?: CrewModelTier;
  readonly dailyBudgetUsd?: number;
  readonly ownerId?: string;
  readonly collaboratorIds?: readonly string[];
  readonly channels?: readonly string[];
  readonly sharedTeams?: readonly string[];
  readonly personalToSharedPolicy?: CrewAccessConfig["personalToSharedPolicy"];
  readonly devEnvironment?: CrewDevEnvironment;
}

export function updateCrewSettings(
  state: HorizonWorkbenchState,
  crewId: string,
  patch: CrewSettingsPatch,
): HorizonWorkbenchState {
  return withCrew(
    state,
    crewId,
    (crew) => {
      if (patch.dailyBudgetUsd !== undefined && patch.dailyBudgetUsd < 0) {
        return crew;
      }
      const nextOwnerId =
        patch.ownerId !== undefined ? patch.ownerId.trim() || crew.ownerId : crew.ownerId;
      const nextCollaboratorIds =
        patch.collaboratorIds !== undefined
          ? normalizeCollaboratorIds(patch.collaboratorIds, nextOwnerId)
          : patch.ownerId !== undefined && crew.collaboratorIds !== undefined
            ? normalizeCollaboratorIds(crew.collaboratorIds, nextOwnerId)
            : crew.collaboratorIds;
      const nextChannels =
        patch.channels !== undefined ? normalizeChannelList(patch.channels) : crew.channels;

      const ownershipChanged = patch.ownerId !== undefined || patch.collaboratorIds !== undefined;
      const derivedTeams = ownershipChanged
        ? deriveCrewSharedTeams(
            state.orgMembers,
            nextOwnerId,
            nextCollaboratorIds,
            patch.sharedTeams,
          )
        : undefined;
      const nextSharedTeams = ownershipChanged
        ? patch.sharedTeams !== undefined
          ? (derivedTeams ?? [])
          : derivedTeams && derivedTeams.length > 0
            ? derivedTeams
            : crew.access.sharedTeams
        : (patch.sharedTeams ?? crew.access.sharedTeams);

      const ownerMember = nextOwnerId
        ? state.orgMembers.find((m) => m.id === nextOwnerId)
        : undefined;
      const nextOwnerLabel =
        ownershipChanged && ownerMember
          ? `${ownerMember.name} (${ownerMember.role})`
          : crew.access.owner;
      const nextActiveUsers = ownershipChanged
        ? Math.max(1, (nextOwnerId ? 1 : 0) + (nextCollaboratorIds?.length ?? 0))
        : crew.access.activeUsers;
      const needsSlackSurface =
        (nextChannels ?? []).some((c) => c.startsWith("#")) &&
        !crew.access.surfaces.includes("Slack");
      const nextSurfaces = needsSlackSurface
        ? ([...crew.access.surfaces, "Slack"] as const)
        : crew.access.surfaces;

      const changed =
        (patch.status !== undefined && patch.status !== crew.status) ||
        (patch.autonomy !== undefined && patch.autonomy !== crew.autonomy) ||
        (patch.modelTier !== undefined && patch.modelTier !== crew.modelTier) ||
        (patch.dailyBudgetUsd !== undefined && patch.dailyBudgetUsd !== crew.dailyBudgetUsd) ||
        nextOwnerId !== crew.ownerId ||
        JSON.stringify(nextCollaboratorIds) !== JSON.stringify(crew.collaboratorIds) ||
        JSON.stringify(nextChannels) !== JSON.stringify(crew.channels) ||
        JSON.stringify(nextSharedTeams) !== JSON.stringify(crew.access.sharedTeams) ||
        nextOwnerLabel !== crew.access.owner ||
        nextActiveUsers !== crew.access.activeUsers ||
        JSON.stringify(nextSurfaces) !== JSON.stringify(crew.access.surfaces) ||
        (patch.personalToSharedPolicy !== undefined &&
          patch.personalToSharedPolicy !== crew.access.personalToSharedPolicy) ||
        (patch.devEnvironment !== undefined &&
          JSON.stringify(patch.devEnvironment) !== JSON.stringify(crew.devEnvironment));

      if (!changed) {
        return crew;
      }
      return {
        ...crew,
        status: patch.status ?? crew.status,
        autonomy: patch.autonomy ?? crew.autonomy,
        modelTier: patch.modelTier ?? crew.modelTier,
        dailyBudgetUsd: patch.dailyBudgetUsd ?? crew.dailyBudgetUsd,
        ...(nextOwnerId !== undefined ? { ownerId: nextOwnerId } : {}),
        ...(nextCollaboratorIds !== undefined ? { collaboratorIds: nextCollaboratorIds } : {}),
        ...(nextChannels !== undefined ? { channels: nextChannels } : {}),
        ...(patch.devEnvironment !== undefined
          ? { devEnvironment: patch.devEnvironment }
          : crew.devEnvironment !== undefined
            ? { devEnvironment: crew.devEnvironment }
            : {}),
        access: {
          ...crew.access,
          owner: nextOwnerLabel,
          sharedTeams: nextSharedTeams,
          activeUsers: nextActiveUsers,
          surfaces: nextSurfaces,
          personalToSharedPolicy:
            patch.personalToSharedPolicy ?? crew.access.personalToSharedPolicy,
        },
      };
    },
    (crew) => busEvent("crew.settings.updated", crewId, `Updated ${crew.name}`, patch),
  );
}

export function modePatch(mode: CrewMode): CrewSettingsPatch {
  if (mode === "dry_run") {
    return { status: "dry_run" };
  }
  return { status: "active", autonomy: mode === "full_auto" ? "autonomous" : "guarded" };
}

export function addNudge(
  state: HorizonWorkbenchState,
  crewId: string,
  text: string,
): HorizonWorkbenchState {
  const nudge = text.trim();
  return withCrew(
    state,
    crewId,
    (crew) =>
      !nudge || crew.nudges?.includes(nudge)
        ? crew
        : { ...crew, nudges: [...(crew.nudges ?? []), nudge] },
    (crew) => busEvent("crew.nudged", crewId, `Nudged ${crew.name}: ${nudge}`, { nudge }),
  );
}

export function removeNudge(
  state: HorizonWorkbenchState,
  crewId: string,
  text: string,
): HorizonWorkbenchState {
  return withCrew(
    state,
    crewId,
    (crew) =>
      crew.nudges?.includes(text)
        ? { ...crew, nudges: crew.nudges.filter((n) => n !== text) }
        : crew,
    (crew) =>
      busEvent("crew.nudge.cleared", crewId, `Cleared nudge on ${crew.name}`, { nudge: text }),
  );
}

export function addGuardrail(
  state: HorizonWorkbenchState,
  crewId: string,
  text: string,
): HorizonWorkbenchState {
  const rule = text.trim().replace(/[.!]+$/, "");
  return withCrew(
    state,
    crewId,
    (crew) =>
      !rule || [...(crew.guardrails ?? []), ...(crew.pausedGuardrails ?? [])].includes(rule)
        ? crew
        : { ...crew, guardrails: [...(crew.guardrails ?? []), rule] },
    (crew) =>
      busEvent("crew.guardrail.added", crewId, `Added guardrail to ${crew.name}: ${rule}`, {
        rule,
      }),
  );
}

export function toggleGuardrail(
  state: HorizonWorkbenchState,
  crewId: string,
  rule: string,
): HorizonWorkbenchState {
  return withCrew(
    state,
    crewId,
    (crew) => {
      const on = crew.guardrails ?? [];
      const off = crew.pausedGuardrails ?? [];
      if (on.includes(rule)) {
        return {
          ...crew,
          guardrails: on.filter((g) => g !== rule),
          pausedGuardrails: [...off, rule],
        };
      }
      if (off.includes(rule)) {
        return {
          ...crew,
          guardrails: [...on, rule],
          pausedGuardrails: off.filter((g) => g !== rule),
        };
      }
      return crew;
    },
    (crew) =>
      busEvent("crew.guardrail.toggled", crewId, `Toggled a guardrail on ${crew.name}`, { rule }),
  );
}

export function removeGuardrail(
  state: HorizonWorkbenchState,
  crewId: string,
  rule: string,
): HorizonWorkbenchState {
  return withCrew(
    state,
    crewId,
    (crew) =>
      crew.guardrails?.includes(rule) || crew.pausedGuardrails?.includes(rule)
        ? {
            ...crew,
            guardrails: crew.guardrails?.filter((g) => g !== rule),
            pausedGuardrails: crew.pausedGuardrails?.filter((g) => g !== rule),
          }
        : crew,
    (crew) =>
      busEvent("crew.guardrail.removed", crewId, `Removed a guardrail from ${crew.name}`, { rule }),
  );
}

export function updateGuardrail(
  state: HorizonWorkbenchState,
  crewId: string,
  oldRule: string,
  nextText: string,
): HorizonWorkbenchState {
  const nextRule = nextText.trim();
  if (!nextRule || nextRule === oldRule) {
    return state;
  }
  return withCrew(
    state,
    crewId,
    (crew) => {
      const on = crew.guardrails ?? [];
      const off = crew.pausedGuardrails ?? [];
      if (on.includes(oldRule)) {
        return { ...crew, guardrails: on.map((g) => (g === oldRule ? nextRule : g)) };
      }
      if (off.includes(oldRule)) {
        return { ...crew, pausedGuardrails: off.map((g) => (g === oldRule ? nextRule : g)) };
      }
      return crew;
    },
    (crew) =>
      busEvent("crew.guardrail.updated", crewId, `Edited a guardrail on ${crew.name}`, {
        oldRule,
        nextRule,
      }),
  );
}

/** Only simple quantitative targets have a defensible progress fraction.
 * Never infer attainment from free text, model activity or a rounded ratio. */
export function metricProgress(target: string, value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) return 0;
  const match =
    /^\s*(<=|>=|≤|≥|<|>|=)?\s*[$€£]?(-?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s*(?:%|[a-zA-Z]+(?:\/[a-zA-Z]+)?)?\s*$/.exec(
      target,
    );
  if (!match) return 0;
  const limit = Number(match[2]?.replaceAll(",", ""));
  if (!Number.isFinite(limit)) return 0;
  const op = match[1];
  const lower = op === "<" || op === "<=" || op === "≤";
  if (op === "=") return value === limit ? 1 : 0;
  const reached = lower
    ? op === "<"
      ? value < limit
      : value <= limit
    : op === ">"
      ? value > limit
      : value >= limit;
  if (reached) return 1;
  if (limit <= 0 || value <= 0) return 0;
  return Math.min(0.99, lower ? limit / value : value / limit);
}

export function updateMetricTarget(
  state: HorizonWorkbenchState,
  crewId: string,
  metricId: string,
  target: string,
): HorizonWorkbenchState {
  const value = target.trim();
  return withCrew(
    state,
    crewId,
    (crew) => {
      const exists = crew.responsibilities.some((r) =>
        r.metrics.some((m) => m.id === metricId && m.target !== value),
      );
      if (!value || !exists) {
        return crew;
      }
      const primary = crew.responsibilities[0]?.metrics[0];
      return {
        ...crew,
        ...(crew.goal && primary?.id === metricId
          ? {
              goal: {
                ...crew.goal,
                targetLabel: value,
                progress: metricProgress(value, primary.series?.at(-1)),
              },
            }
          : {}),
        responsibilities: crew.responsibilities.map((r) => ({
          ...r,
          metrics: r.metrics.map((m) =>
            m.id === metricId
              ? {
                  ...m,
                  target: value,
                  status:
                    metricProgress(value, m.series?.at(-1)) === 1
                      ? ("on_track" as const)
                      : ("watch" as const),
                }
              : m,
          ),
        })),
      };
    },
    (crew) =>
      busEvent("crew.target.updated", crewId, `Set a new target on ${crew.name}: ${value}`, {
        metricId,
        target: value,
      }),
  );
}

function slug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

export function toggleCollaborator(
  state: HorizonWorkbenchState,
  crewId: string,
  peerCrewId: string,
): HorizonWorkbenchState {
  const peer = state.crews.find((c) => c.id === peerCrewId);
  if (!peer || peerCrewId === crewId) {
    return state;
  }
  return withCrew(
    state,
    crewId,
    (crew) =>
      crew.collaborations.some((c) => c.peerCrewId === peerCrewId)
        ? {
            ...crew,
            collaborations: crew.collaborations.filter((c) => c.peerCrewId !== peerCrewId),
          }
        : {
            ...crew,
            collaborations: [
              ...crew.collaborations,
              {
                peerCrewId,
                peerCrewName: peer.name,
                direction: "outbound",
                contractSchema: `${slug(crew.name)}.to.${slug(peer.name)}.v1`,
                allowedTopics: [`crew.${slug(crew.name)}.handoff`],
                status: "monitored",
              },
            ],
          },
    (crew) =>
      busEvent("crew.contract.changed", crewId, `Changed who ${crew.name} can work with`, {
        peerCrewId,
      }),
  );
}

export function rollbackMetaPatch(
  state: HorizonWorkbenchState,
  proposalId: string,
): HorizonWorkbenchState {
  const proposal = findUniqueMetaProposal(state, proposalId);
  if (!proposal || proposal.status !== "promoted") {
    return state;
  }
  return {
    ...state,
    crews: state.crews.map((crew) =>
      crew.id === proposal.crewId &&
      proposal.baseVersion &&
      (!proposal.candidateVersion || crew.harnessVersion === proposal.candidateVersion)
        ? { ...crew, harnessVersion: proposal.baseVersion }
        : crew,
    ),
    metaProposals: state.metaProposals.map((p) =>
      p.id === proposalId ? { ...p, status: "rolled_back" as const } : p,
    ),
    busEvents: [
      busEvent("meta.patch.rolled_back", proposal.crewId, `Rolled back "${proposal.title}"`, {
        proposalId,
        ...(proposal.baseVersion ? { revertToVersion: proposal.baseVersion } : {}),
      }),
      ...state.busEvents,
    ],
  };
}

export function rollbackCanary(
  state: HorizonWorkbenchState,
  crewId: string,
  canaryId: string,
): HorizonWorkbenchState {
  return withCrew(
    state,
    crewId,
    (crew) =>
      crew.canaries?.some((c) => c.id === canaryId && c.status !== "rolled_back")
        ? {
            ...crew,
            canaries: crew.canaries.map((c) =>
              c.id === canaryId ? { ...c, status: "rolled_back" as const } : c,
            ),
          }
        : crew,
    (crew) =>
      busEvent("crew.canary.rolled_back", crewId, `Rolled back a canary on ${crew.name}`, {
        canaryId,
      }),
  );
}

export function archiveCrew(state: HorizonWorkbenchState, crewId: string): HorizonWorkbenchState {
  const crew = state.crews.find((c) => c.id === crewId);
  if (!crew) {
    return state;
  }
  return {
    ...state,
    crews: state.crews.filter((c) => c.id !== crewId),
    workingNow: state.workingNow.filter((w) => w.crewId !== crewId),
    sandboxPools: state.sandboxPools.map((p) =>
      p.id === crew.sandboxPoolId ? { ...p, capacityUsed: Math.max(0, p.capacityUsed - 1) } : p,
    ),
    busEvents: [
      busEvent("crew.archived", crewId, `Archived ${crew.name}`, { crewId }),
      ...state.busEvents,
    ],
  };
}

export function simulateScenarios(
  state: HorizonWorkbenchState,
  crewId: string,
): HorizonWorkbenchState {
  const crew = state.crews.find((c) => c.id === crewId);
  if (!crew) {
    return state;
  }
  const offset = state.refiningScenarios.filter((s) => s.crewId === crewId).length;
  const rules = crew.guardrails?.length
    ? crew.guardrails.slice(0, 3)
    : ["Confirm with an owner before acting"];
  const scenarios: RefiningScenario[] = rules.map((rule, idx) => ({
    id: `${crewId}/sim-${offset + idx + 1}`,
    crewId,
    title: rule.slice(0, 72),
    customerContext: `${crew.name} · boundary check`,
    triggerSignal: "sim.guardrail.check",
    proposedActionType: "escalate_csm",
    proposedExecution: `Paused for review under guardrail: "${rule}".`,
    policyCheck: "Paused by active guardrail.",
    status: "needs_review",
  }));
  return {
    ...state,
    refiningScenarios: [...state.refiningScenarios, ...scenarios],
    busEvents: [
      busEvent(
        "refine.simulation.ran",
        crewId,
        `Tested ${crew.name} on ${scenarios.length} guardrail ${scenarios.length === 1 ? "case" : "cases"}`,
        { count: scenarios.length },
      ),
      ...state.busEvents,
    ],
  };
}
