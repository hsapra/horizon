import type { AgentHarnessSpec, AgentTier } from "./replay.js";
import { isExternalWriteTool } from "./scoring.js";
import { type WorkItem, type WorkItemStatus, selectActionableWorkItems } from "./work-items.js";

export type PersistentAgentMode = "read_only" | "coder" | "verify" | "coordinator";

export interface PersistentAgentNode {
  readonly id: string;
  readonly name: string;
  readonly role: string;
  readonly specPath: string;
  readonly mode: PersistentAgentMode;
  readonly modelTier: AgentTier;
  /**
   * Optional explicit tool allowlist for this persistent agent.
   * When empty, mode-level runtime permissions apply; when non-empty, only listed tools
   * (plus always-available work/memory tools for the mode) are permitted.
   */
  readonly allowedTools: readonly string[];
  /** Persistent skill playbooks (`skills/*.md`) bound directly to this agent's prompt. */
  readonly boundSkills: readonly string[];
  /** Persistent per-agent craft memory file (`memory/agents/<id>.md`). */
  readonly memoryPath: string;
  readonly maxSteps: number;
  readonly status: "active" | "retired";
}

export type FleetRouteTrigger =
  | { readonly kind: "stage"; readonly stage: WorkItemStatus }
  | { readonly kind: "event"; readonly topic: string }
  | { readonly kind: "schedule" };

export interface FleetStageRoute {
  readonly id: string;
  readonly trigger: FleetRouteTrigger;
  readonly targetKind: "program" | "agent";
  /** Primary persistent agent ID or program path/ID handling this trigger. */
  readonly targetId: string;
  /** Optional additional persistent agent IDs that can fan out in parallel for this route. */
  readonly parallelTargetIds?: readonly string[];
  /** Fallback persistent agent ID when a primary program escalates or a target is retired. */
  readonly fallbackAgentId?: string;
}

/**
 * Authoritative, versioned persistent fleet topology (`fleet.json`).
 * Zero arbitrary caps on agent count: crews may run as few or as many persistent agents
 * and autonomous `$0` programs as their goal and trace evidence warrant, evolved by Meta-Loops.
 */
export interface FleetTopology {
  readonly version: number;
  readonly strictRoster: boolean;
  readonly agents: readonly PersistentAgentNode[];
  readonly routes: readonly FleetStageRoute[];
}

export interface StarterAgentDraft {
  readonly id?: string;
  readonly name: string;
  readonly role: string;
  readonly mode?: PersistentAgentMode;
  readonly tier?: AgentTier;
  readonly allowedTools?: readonly string[];
  readonly boundSkills?: readonly string[];
  readonly maxSteps?: number;
}

export function slugifyAgentId(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return slug || "agent";
}

function defaultMaxStepsForMode(mode: PersistentAgentMode): number {
  if (mode === "coder") {
    return 14;
  }
  if (mode === "coordinator") {
    return 12;
  }
  if (mode === "verify") {
    return 8;
  }
  return 10;
}

function resolveStarterMode(
  draft: StarterAgentDraft,
  index: number,
  total: number,
): PersistentAgentMode {
  if (draft.mode) {
    return draft.mode;
  }
  if (total === 1) {
    return "coordinator";
  }
  return index === 0 ? "read_only" : "coder";
}

function defaultRoutesForAgents(
  agents: readonly PersistentAgentNode[],
): readonly FleetStageRoute[] {
  const active = agents.filter((a) => a.status === "active");
  const firstActive = active[0];
  if (!firstActive) {
    return [];
  }
  const pick = (modes: readonly PersistentAgentMode[]): PersistentAgentNode => {
    for (const m of modes) {
      const hit = active.find((a) => a.mode === m);
      if (hit) {
        return hit;
      }
    }
    return firstActive;
  };

  const observer = pick(["read_only", "coordinator", "coder"]);
  const executor = pick(["coder", "coordinator", "read_only"]);
  const verifier = pick(["verify", "read_only", "coordinator"]);
  const coordinator = pick(["coordinator", "coder", "read_only"]);

  const stageMap: readonly (readonly [WorkItemStatus, PersistentAgentNode])[] = [
    ["discovered", observer],
    ["investigating", observer],
    ["ready", executor],
    ["executing", executor],
    ["verifying", verifier],
    ["measuring", observer],
    ["blocked", coordinator],
    ["waiting", coordinator],
  ];

  const routes: FleetStageRoute[] = [
    {
      id: "route_schedule",
      trigger: { kind: "schedule" },
      targetKind: "agent",
      targetId: observer.id,
      fallbackAgentId: coordinator.id,
    },
    ...stageMap.map(([stage, target]) => ({
      id: `route_stage_${stage}`,
      trigger: { kind: "stage" as const, stage },
      targetKind: "agent" as const,
      targetId: target.id,
      fallbackAgentId: coordinator.id,
    })),
    {
      id: "route_event_default",
      trigger: { kind: "event", topic: "*" },
      targetKind: "agent",
      targetId: coordinator.id,
      fallbackAgentId: observer.id,
    },
  ];
  return routes;
}

/**
 * Builds a clean, persistent starter `FleetTopology` with zero hardcoded agent-count clamp:
 * - Preserves whatever goal-tailored starter agents and/or existing `agents/*.md` specs exist.
 * - Falls back to a minimal 3-agent persistent spine (`observer`, `executor`, `verifier`) ONLY
 *   when neither starter agents nor existing specs were supplied.
 */
export function buildStarterFleetTopology(input?: {
  readonly starterAgents?: readonly StarterAgentDraft[];
  readonly existingAgentSpecs?: readonly AgentHarnessSpec[];
  readonly strictRoster?: boolean;
}): FleetTopology {
  const byId = new Map<string, PersistentAgentNode>();

  const registerNode = (node: PersistentAgentNode): void => {
    if (!byId.has(node.id)) {
      byId.set(node.id, node);
    }
  };

  // 1. Hydrate existing persisted agents/*.md specs first (preserving evolved specs on disk).
  for (const spec of input?.existingAgentSpecs ?? []) {
    const id = slugifyAgentId(spec.slug || spec.name);
    const mode: PersistentAgentMode = spec.isVerifier
      ? "verify"
      : spec.isLead
        ? "coordinator"
        : "coder";
    registerNode({
      id,
      name: spec.name,
      role: spec.role,
      specPath: spec.path,
      mode,
      modelTier: spec.tier,
      allowedTools: [],
      boundSkills: [],
      memoryPath: `memory/agents/${id}.md`,
      maxSteps: defaultMaxStepsForMode(mode),
      status: spec.status,
    });
  }

  // 2. Add goal-tailored starter agents drafted during crew planning (arbitrary count).
  const starters = input?.starterAgents ?? [];
  for (let i = 0; i < starters.length; i += 1) {
    const draft = starters[i];
    if (!draft || !draft.name.trim()) {
      continue;
    }
    const id = slugifyAgentId(draft.id || draft.name);
    const mode = resolveStarterMode(draft, i, starters.length);
    const modelTier: AgentTier =
      draft.tier ??
      (mode === "coordinator" ? "lead" : mode === "read_only" ? "specialist" : "specialist");
    registerNode({
      id,
      name: draft.name.trim(),
      role: draft.role.trim() || `${draft.name.trim()} specialist`,
      specPath: `agents/${id}.md`,
      mode,
      modelTier,
      allowedTools: draft.allowedTools ? [...draft.allowedTools] : [],
      boundSkills: draft.boundSkills ? [...draft.boundSkills] : [],
      memoryPath: `memory/agents/${id}.md`,
      maxSteps:
        draft.maxSteps && draft.maxSteps >= 2 ? draft.maxSteps : defaultMaxStepsForMode(mode),
      status: "active",
    });
  }

  // 3. Minimal domain-agnostic fallback ONLY when no starter agents or disk specs exist.
  if (byId.size === 0) {
    const defaults: readonly PersistentAgentNode[] = [
      {
        id: "observer",
        name: "Observer",
        role: "Inspect connected systems, incoming events, and prior art to surface and prioritize WorkItems",
        specPath: "agents/observer.md",
        mode: "read_only",
        modelTier: "specialist",
        allowedTools: [],
        boundSkills: [],
        memoryPath: "memory/agents/observer.md",
        maxSteps: 10,
        status: "active",
      },
      {
        id: "executor",
        name: "Executor",
        role: "Own active WorkItems end-to-end across implementation, Code-Mode software authoring, and delivery prep",
        specPath: "agents/executor.md",
        mode: "coder",
        modelTier: "lead",
        allowedTools: [],
        boundSkills: [],
        memoryPath: "memory/agents/executor.md",
        maxSteps: 14,
        status: "active",
      },
      {
        id: "verifier",
        name: "Independent Verifier",
        role: "Independently verify deliverables in a fresh context window before live delivery",
        specPath: "agents/verifier.md",
        mode: "verify",
        modelTier: "specialist",
        allowedTools: [],
        boundSkills: [],
        memoryPath: "memory/agents/verifier.md",
        maxSteps: 8,
        status: "active",
      },
    ];
    for (const node of defaults) {
      registerNode(node);
    }
  }

  const agents = [...byId.values()];
  return {
    version: 1,
    strictRoster: input?.strictRoster ?? true,
    agents,
    routes: defaultRoutesForAgents(agents),
  };
}

const VALID_MODES = new Set<PersistentAgentMode>(["read_only", "coder", "verify", "coordinator"]);
const VALID_TIERS = new Set<AgentTier>(["lead", "specialist", "fast"]);

export function validateFleetTopology(
  raw: unknown,
):
  | { readonly ok: true; readonly topology: FleetTopology }
  | { readonly ok: false; readonly error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "fleet.json must be a JSON object" };
  }
  const rec = raw as Record<string, unknown>;
  if (!Array.isArray(rec.agents) || rec.agents.length === 0) {
    return { ok: false, error: "fleet.json must define at least one persistent agent in agents[]" };
  }

  const agents: PersistentAgentNode[] = [];
  const seenIds = new Set<string>();
  for (const entry of rec.agents) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      return { ok: false, error: "Every entry in agents[] must be an object" };
    }
    const a = entry as Record<string, unknown>;
    const rawId = typeof a.id === "string" ? a.id.trim() : "";
    const name = typeof a.name === "string" ? a.name.trim() : "";
    const id = slugifyAgentId(rawId || name);
    if (!id || !name) {
      return { ok: false, error: "Every persistent agent requires non-empty id and name" };
    }
    if (seenIds.has(id)) {
      return { ok: false, error: `Duplicate persistent agent id "${id}" in fleet.json` };
    }
    seenIds.add(id);

    const mode =
      typeof a.mode === "string" && VALID_MODES.has(a.mode as PersistentAgentMode)
        ? (a.mode as PersistentAgentMode)
        : null;
    if (!mode) {
      return { ok: false, error: `Invalid mode "${String(a.mode)}" for agent "${id}"` };
    }
    const modelTier =
      typeof a.modelTier === "string" && VALID_TIERS.has(a.modelTier as AgentTier)
        ? (a.modelTier as AgentTier)
        : "specialist";
    const status: "active" | "retired" = a.status === "retired" ? "retired" : "active";
    const specPath =
      typeof a.specPath === "string" && a.specPath.trim() && !a.specPath.includes("..")
        ? a.specPath.trim().replace(/^\/+/, "")
        : `agents/${id}.md`;
    const memoryPath =
      typeof a.memoryPath === "string" && a.memoryPath.trim() && !a.memoryPath.includes("..")
        ? a.memoryPath.trim().replace(/^\/+/, "")
        : `memory/agents/${id}.md`;
    const allowedTools = Array.isArray(a.allowedTools)
      ? a.allowedTools
          .filter((t): t is string => typeof t === "string" && t.trim().length > 0)
          .map((t) => t.trim())
      : [];
    const boundSkills = Array.isArray(a.boundSkills)
      ? a.boundSkills
          .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
          .map((s) => s.trim())
      : [];
    const maxSteps =
      typeof a.maxSteps === "number" && Number.isFinite(a.maxSteps) && a.maxSteps >= 1
        ? Math.round(a.maxSteps)
        : defaultMaxStepsForMode(mode);

    agents.push({
      id,
      name,
      role: typeof a.role === "string" && a.role.trim() ? a.role.trim() : `${name} specialist`,
      specPath,
      mode,
      modelTier,
      allowedTools,
      boundSkills,
      memoryPath,
      maxSteps,
      status,
    });
  }

  if (!agents.some((a) => a.status === "active")) {
    return { ok: false, error: "fleet.json must keep at least one active persistent agent" };
  }

  const activeIds = new Set(agents.filter((a) => a.status === "active").map((a) => a.id));
  const rawRoutes = Array.isArray(rec.routes) ? rec.routes : [];
  const routes: FleetStageRoute[] = [];
  for (let i = 0; i < rawRoutes.length; i += 1) {
    const entry = rawRoutes[i];
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const r = entry as Record<string, unknown>;
    const trig = r.trigger as Record<string, unknown> | undefined;
    if (!trig || typeof trig !== "object") {
      continue;
    }
    let trigger: FleetRouteTrigger | null = null;
    if (trig.kind === "schedule") {
      trigger = { kind: "schedule" };
    } else if (trig.kind === "event" && typeof trig.topic === "string" && trig.topic.trim()) {
      trigger = { kind: "event", topic: trig.topic.trim() };
    } else if (trig.kind === "stage" && typeof trig.stage === "string" && trig.stage.trim()) {
      trigger = { kind: "stage", stage: trig.stage.trim() as WorkItemStatus };
    }
    if (!trigger) {
      continue;
    }
    const targetKind: "program" | "agent" = r.targetKind === "program" ? "program" : "agent";
    const targetId = typeof r.targetId === "string" ? r.targetId.trim() : "";
    if (!targetId) {
      continue;
    }
    if (targetKind === "agent" && !seenIds.has(targetId)) {
      return {
        ok: false,
        error: `Route "${String(r.id ?? i)}" references unknown agent "${targetId}"`,
      };
    }
    const parallelTargetIds = Array.isArray(r.parallelTargetIds)
      ? r.parallelTargetIds.filter(
          (id): id is string => typeof id === "string" && activeIds.has(id.trim()),
        )
      : undefined;
    const fallbackAgentId =
      typeof r.fallbackAgentId === "string" && seenIds.has(r.fallbackAgentId.trim())
        ? r.fallbackAgentId.trim()
        : undefined;
    routes.push({
      id: typeof r.id === "string" && r.id.trim() ? r.id.trim() : `route_${i + 1}`,
      trigger,
      targetKind,
      targetId,
      ...(parallelTargetIds && parallelTargetIds.length > 0 ? { parallelTargetIds } : {}),
      ...(fallbackAgentId ? { fallbackAgentId } : {}),
    });
  }

  return {
    ok: true,
    topology: {
      version:
        typeof rec.version === "number" && Number.isFinite(rec.version) && rec.version >= 1
          ? Math.round(rec.version)
          : 1,
      strictRoster: rec.strictRoster !== false,
      agents,
      routes: routes.length > 0 ? routes : defaultRoutesForAgents(agents),
    },
  };
}

export function parseFleetTopologyJson(
  raw: string,
):
  | { readonly ok: true; readonly topology: FleetTopology }
  | { readonly ok: false; readonly error: string } {
  try {
    return validateFleetTopology(JSON.parse(raw));
  } catch (err) {
    return {
      ok: false,
      error: `Invalid fleet.json: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function serializeFleetTopology(topology: FleetTopology): string {
  return `${JSON.stringify(topology, null, 2)}\n`;
}

/**
 * Pure security boundary diff: detects any newly added external write tool grants or wildcard
 * tool expansions on any persistent agent when evolving `fleet.json`. Any non-empty return
 * forces Meta-Loop promotion through the Human Inbox (`expandsWritePermissions: true`).
 */
export function diffFleetTopologyWritePermissions(
  prev: FleetTopology | null,
  next: FleetTopology,
  isWriteTool: (tool: string) => boolean = isExternalWriteTool,
): readonly string[] {
  const prevById = new Map((prev?.agents ?? []).map((a) => [a.id, a]));
  const expansions: string[] = [];

  for (const agent of next.agents) {
    if (agent.status !== "active") {
      continue;
    }
    const prior = prevById.get(agent.id);
    const priorSet = new Set(prior?.allowedTools ?? []);
    for (const tool of agent.allowedTools) {
      if (priorSet.has(tool)) {
        continue;
      }
      if (tool === "*" || tool.endsWith(".*") || isWriteTool(tool)) {
        expansions.push(`${agent.id}:${tool}`);
      }
    }
  }
  return expansions;
}

export interface FleetRouteResolution {
  readonly primaryAgent: PersistentAgentNode;
  readonly parallelAgents: readonly PersistentAgentNode[];
  readonly routeId: string;
  readonly routeReason: string;
  readonly focusWorkItem?: WorkItem;
}

/**
 * Deterministic runtime fleet router: maps inbound events, schedules, and durable WorkItem
 * stages directly onto registered persistent agents in `fleet.json` without burning LLM
 * turns just to decide who owns the next stage.
 */
export function resolveFleetRoute(
  topology: FleetTopology,
  input: {
    readonly trigger?: { readonly topic: string; readonly triggerKind?: string };
    readonly activeWorkItems: readonly WorkItem[];
    readonly preferredAgentId?: string;
    readonly targetEntityKey?: string;
    readonly ownerRole?: string;
  },
): FleetRouteResolution | null {
  const activeAgents = topology.agents.filter((a) => a.status === "active");
  if (activeAgents.length === 0) {
    return null;
  }
  const activeById = new Map(activeAgents.map((a) => [a.id, a]));
  const entityWorkItem = input.targetEntityKey
    ? input.activeWorkItems.find(
        (w) => w.id === input.targetEntityKey || w.entityKey === input.targetEntityKey,
      )
    : undefined;

  const findAgentByOwner = (roleOrId: string | undefined): PersistentAgentNode | undefined => {
    if (!roleOrId?.trim()) {
      return undefined;
    }
    const slug = slugifyAgentId(roleOrId);
    const byId = activeById.get(slug);
    if (byId) {
      return byId;
    }
    const lower = roleOrId.trim().toLowerCase();
    return activeAgents.find((a) => a.name.trim().toLowerCase() === lower);
  };

  const resolveFromRoute = (
    route: FleetStageRoute,
    routeReason: string,
    focusWorkItem?: WorkItem,
  ): FleetRouteResolution | null => {
    const primary =
      route.targetKind === "agent"
        ? (activeById.get(route.targetId) ??
          (route.fallbackAgentId ? activeById.get(route.fallbackAgentId) : undefined))
        : route.fallbackAgentId
          ? activeById.get(route.fallbackAgentId)
          : undefined;
    if (!primary) {
      return null;
    }
    const parallelAgents = (route.parallelTargetIds ?? [])
      .map((id) => activeById.get(id))
      .filter((a): a is PersistentAgentNode => Boolean(a && a.id !== primary.id));
    return {
      primaryAgent: primary,
      parallelAgents,
      routeId: route.id,
      routeReason,
      ...(focusWorkItem ? { focusWorkItem } : {}),
    };
  };

  // 1. Explicit agent override (e.g. program escalation targeting a specific persistent agent)
  if (input.preferredAgentId) {
    const hit = findAgentByOwner(input.preferredAgentId);
    if (hit) {
      const focus = entityWorkItem ?? input.activeWorkItems[0];
      return {
        primaryAgent: hit,
        parallelAgents: [],
        routeId: "route_explicit",
        routeReason: `Explicitly routed to persistent agent "${hit.name}"`,
        ...(focus ? { focusWorkItem: focus } : {}),
      };
    }
  }

  // 1b. Persistent owner continuity: if the targeted WorkItem (or escalation) already has an
  // accountable owner in the fleet topology, resume that SAME owner directly in context.
  const ownerCandidate = input.ownerRole ?? entityWorkItem?.ownerRole;
  if (ownerCandidate) {
    const ownerAgent = findAgentByOwner(ownerCandidate);
    if (ownerAgent) {
      return {
        primaryAgent: ownerAgent,
        parallelAgents: [],
        routeId: "route_persistent_owner",
        routeReason: `Resumed accountable owner "${ownerAgent.name}"${entityWorkItem ? ` for WorkItem "${entityWorkItem.id}"` : ""}`,
        ...(entityWorkItem ? { focusWorkItem: entityWorkItem } : {}),
      };
    }
  }

  // 2. Exact inbound event topic match (non-wildcard first)
  if (input.trigger?.topic) {
    const exactEventRoute = topology.routes.find(
      (r) => r.trigger.kind === "event" && r.trigger.topic === input.trigger?.topic,
    );
    if (exactEventRoute) {
      const resolved = resolveFromRoute(
        exactEventRoute,
        `Matched event route "${input.trigger.topic}"`,
        entityWorkItem ?? selectActionableWorkItems(input.activeWorkItems, 1)[0],
      );
      if (resolved) {
        return resolved;
      }
    }
  }

  // 3. Targeted entity WorkItem (when present) or highest-priority actionable WorkItem stage route
  const topItem = entityWorkItem ?? selectActionableWorkItems(input.activeWorkItems, 1)[0];
  if (topItem) {
    const stageRoute = topology.routes.find(
      (r) => r.trigger.kind === "stage" && r.trigger.stage === topItem.status,
    );
    if (stageRoute) {
      const resolved = resolveFromRoute(
        stageRoute,
        `Routed WorkItem "${topItem.title}" (${topItem.status}) via ${stageRoute.id}`,
        topItem,
      );
      if (resolved) {
        return resolved;
      }
    }
  }

  // 4. Wildcard event route when a non-schedule inbound event fired with no actionable stage match
  const isScheduledTick =
    input.trigger?.triggerKind === "schedule" || input.trigger?.topic === "crew.goal.tick";
  if (input.trigger?.topic && !isScheduledTick) {
    const wildcardRoute = topology.routes.find(
      (r) => r.trigger.kind === "event" && r.trigger.topic === "*",
    );
    if (wildcardRoute) {
      const resolved = resolveFromRoute(
        wildcardRoute,
        `Matched default event route for "${input.trigger.topic}"`,
      );
      if (resolved) {
        return resolved;
      }
    }
  }

  // 5. Scheduled observation route
  const scheduleRoute = topology.routes.find((r) => r.trigger.kind === "schedule");
  if (scheduleRoute) {
    const resolved = resolveFromRoute(scheduleRoute, "Matched scheduled fleet route");
    if (resolved) {
      return resolved;
    }
  }

  // 6. Fallback to first active agent
  const fallback = activeAgents[0];
  if (!fallback) {
    return null;
  }
  return {
    primaryAgent: fallback,
    parallelAgents: [],
    routeId: "route_fallback",
    routeReason: `Defaulted to active persistent agent "${fallback.name}"`,
    ...(topItem ? { focusWorkItem: topItem } : {}),
  };
}

/**
 * Strict persistent roster check for runtime handoffs (`fleet.delegate`):
 * resolves ONLY active persistent agents registered in `fleet.json`. Rejects ad-hoc
 * throwaway role names cleanly so new persistent roles are evolved via Meta-Loops.
 */
export function resolveStrictRosterHandoff(
  topology: FleetTopology,
  requestedRoleOrId: string,
):
  | { readonly ok: true; readonly agent: PersistentAgentNode }
  | {
      readonly ok: false;
      readonly registeredAgents: readonly string[];
      readonly message: string;
    } {
  const active = topology.agents.filter((a) => a.status === "active");
  const norm = requestedRoleOrId.trim().toLowerCase();
  const normSlug = slugifyAgentId(requestedRoleOrId);

  const exact = active.find(
    (a) =>
      a.id.toLowerCase() === norm ||
      a.id === normSlug ||
      a.name.trim().toLowerCase() === norm ||
      slugifyAgentId(a.name) === normSlug,
  );
  if (exact) {
    return { ok: true, agent: exact };
  }

  const registeredAgents = active.map((a) => `${a.id} (${a.name} [${a.mode}])`);
  return {
    ok: false,
    registeredAgents,
    message: `Strict persistent roster enabled: "${requestedRoleOrId}" is not a registered agent in fleet.json. Hand off ONLY to registered fleet agents (${registeredAgents.join(", ")}), or record a role gap in BACKLOG/MEMORY so the Meta-Loop can evolve a new persistent agent.`,
  };
}
