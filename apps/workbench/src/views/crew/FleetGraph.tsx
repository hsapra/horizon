import type { FleetTopology, SessionRecord, TraceEvent } from "@horizon/core";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { ExpandableText } from "../../components/ExpandableText";

export interface AgentNode {
  readonly id: string; // "lead" or workerId
  readonly agentId?: string;
  readonly parentId: string | null;
  readonly role: string;
  readonly mode: "lead" | "read_only" | "coder" | "verify" | "manager";
  readonly depth: number;
  readonly model: string;
  readonly status: "running" | "completed" | "failed";
  readonly verdict?: "pass" | "fail";
  readonly turns: number;
  readonly toolCalls: number;
  readonly costUsd: number;
  readonly activity: string;
  readonly taskPreview?: string;
  readonly children: readonly AgentNode[];
}

export interface AgentTraceFilter {
  readonly id: string;
  readonly role: string;
  readonly mode: AgentNode["mode"];
}

export function eventMatchesAgent(evt: TraceEvent, filter: AgentTraceFilter): boolean {
  // Older recordings only encoded worker names in model labels. Never let a
  // matching name override a recorded identity.
  if (evt.kind === "llm_turn" && evt.workerId) return evt.workerId === filter.id;
  if (evt.kind === "tool_call" && typeof evt.args._workerId === "string") {
    return evt.args._workerId === filter.id;
  }
  if (filter.id === "lead") {
    if (evt.kind === "inbound_trigger" || evt.kind === "decision" || evt.kind === "clock_advance") {
      return true;
    }
    if (evt.kind === "worker_status") {
      return false;
    }
    if (evt.kind === "llm_turn") {
      return !evt.model.includes(" · ") || evt.model.endsWith(" · wrap-up");
    }
    if (evt.kind === "tool_call") {
      return !evt.args._worker && !evt.args._workerId;
    }
    return false;
  }

  if (evt.kind === "worker_status") {
    return evt.workerId === filter.id;
  }
  if (evt.kind === "tool_call") {
    return (
      typeof evt.args._worker === "string" &&
      evt.args._worker.toLowerCase().startsWith(filter.role.toLowerCase())
    );
  }
  if (evt.kind === "llm_turn") {
    return evt.model.toLowerCase().includes(` · ${filter.role.toLowerCase()} [`);
  }
  return false;
}

interface MutableNode {
  id: string;
  agentId?: string;
  parentId: string | null;
  role: string;
  mode: AgentNode["mode"];
  depth: number;
  model: string;
  status: "running" | "completed" | "failed";
  verdict?: "pass" | "fail";
  turns: number;
  toolCalls: number;
  costUsd: number;
  activity: string;
  taskPreview?: string;
  children: MutableNode[];
}

export function isRunning(session: SessionRecord) {
  return (
    session.mode === "live" &&
    !session.outcome &&
    !session.events.some((e) => e.kind === "decision")
  );
}

export function sessionTask(session: SessionRecord): string | undefined {
  const trigger = session.events.find((e) => e.kind === "inbound_trigger");
  const title = trigger?.payload.workItemTitle;
  return session.workItemId && typeof title === "string" ? title : undefined;
}

export function resolveRootRoleLabel(
  session: SessionRecord,
  fleetTopology?: FleetTopology,
): string {
  if (!session.activeAgentId) {
    return session.events.some((e) => e.kind === "decision" && e.plane === "script")
      ? "Automation"
      : "Crew lead";
  }
  const matched = fleetTopology?.agents.find((a) => a.id === session.activeAgentId);
  if (matched?.name) {
    return matched.name;
  }
  return session.activeAgentId
    .split(/[-_]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

export function buildDelegationTree(
  session: SessionRecord,
  fleetTopology?: FleetTopology,
): AgentNode {
  const isLiveRun = isRunning(session);
  const task = sessionTask(session);

  const leadModel =
    session.events.find(
      (e): e is Extract<TraceEvent, { kind: "llm_turn" }> =>
        e.kind === "llm_turn" &&
        !e.workerId &&
        (!e.model.includes(" · ") || e.model.endsWith(" · wrap-up")),
    )?.model ?? "lead";

  const nodes = new Map<string, MutableNode>();
  const leadNode: MutableNode = {
    id: "lead",
    ...(session.activeAgentId ? { agentId: session.activeAgentId } : {}),
    ...(task ? { taskPreview: task } : {}),
    parentId: null,
    role: resolveRootRoleLabel(session, fleetTopology),
    mode: "lead",
    depth: 0,
    model: leadModel.replace(" · wrap-up", ""),
    status: isLiveRun ? "running" : session.outcome?.passed === false ? "failed" : "completed",
    turns: 0,
    toolCalls: 0,
    costUsd: 0,
    activity: isLiveRun ? "Running…" : (session.outcome?.summary ?? "Completed run"),
    children: [],
  };
  nodes.set("lead", leadNode);

  for (const evt of session.events) {
    if (evt.kind !== "worker_status") {
      continue;
    }
    const existing = nodes.get(evt.workerId);
    if (!existing) {
      nodes.set(evt.workerId, {
        id: evt.workerId,
        ...(evt.agentId ? { agentId: evt.agentId } : {}),
        parentId: evt.parentId || "lead",
        role: evt.role,
        mode: evt.mode,
        depth: evt.depth,
        model: evt.model,
        status: evt.status,
        ...(evt.verdict ? { verdict: evt.verdict } : {}),
        turns: evt.stepsUsed ?? 0,
        toolCalls: evt.toolCalls ?? 0,
        costUsd: evt.costUsd ?? 0,
        activity: evt.summary ?? evt.taskPreview ?? "Running…",
        ...(evt.taskPreview ? { taskPreview: evt.taskPreview } : {}),
        children: [],
      });
    } else {
      existing.status = evt.status;
      if (evt.verdict) {
        existing.verdict = evt.verdict;
      }
      if (evt.stepsUsed !== undefined) {
        existing.turns = Math.max(existing.turns, evt.stepsUsed);
      }
      if (evt.toolCalls !== undefined) {
        existing.toolCalls = Math.max(existing.toolCalls, evt.toolCalls);
      }
      if (evt.costUsd !== undefined) {
        existing.costUsd = Math.max(existing.costUsd, evt.costUsd);
      }
      if (evt.summary) {
        existing.activity = evt.summary;
      }
    }
  }

  // Backwards-compatible fallback for recorded sessions created before worker_status events
  if (nodes.size === 1) {
    let legacyIdx = 0;
    for (const evt of session.events) {
      if (evt.kind !== "tool_call" || evt.tool !== "fleet.delegate") {
        continue;
      }
      const resRec =
        evt.result && typeof evt.result === "object" && !Array.isArray(evt.result)
          ? (evt.result as { results?: unknown })
          : null;
      const items = Array.isArray(resRec?.results) ? resRec.results : [];
      for (const item of items) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          continue;
        }
        const w = item as Record<string, unknown>;
        const role = typeof w.role === "string" ? w.role.trim() : "";
        if (!role) {
          continue;
        }
        legacyIdx += 1;
        const id = `legacy_${legacyIdx}`;
        const mode =
          w.mode === "coder" || w.mode === "verify" || w.mode === "manager" ? w.mode : "read_only";
        const verdict = w.verdict === "pass" || w.verdict === "fail" ? w.verdict : undefined;
        nodes.set(id, {
          id,
          parentId: "lead",
          role,
          mode,
          depth: typeof w.depth === "number" ? w.depth : 1,
          model: typeof w.model === "string" ? w.model : "specialist",
          status: verdict === "fail" ? "failed" : "completed",
          ...(verdict ? { verdict } : {}),
          turns: typeof w.stepsUsed === "number" ? w.stepsUsed : 1,
          toolCalls: typeof w.toolCalls === "number" ? w.toolCalls : 0,
          costUsd: typeof w.costUsd === "number" ? w.costUsd : 0,
          activity: typeof w.output === "string" ? w.output.slice(0, 1_200) : "Completed",
          children: [],
        });
      }
    }
  }

  const roleLookup = new Map<string, MutableNode>();
  for (const n of nodes.values()) {
    if (n.id !== "lead") {
      roleLookup.set(n.role.toLowerCase(), n);
    }
  }

  const liveTurns = new Map<string, number>();
  const liveTools = new Map<string, number>();
  const liveCost = new Map<string, number>();

  for (const evt of session.events) {
    if (evt.kind === "llm_turn") {
      if (evt.workerId) {
        liveTurns.set(evt.workerId, (liveTurns.get(evt.workerId) ?? 0) + 1);
        liveCost.set(evt.workerId, (liveCost.get(evt.workerId) ?? 0) + evt.costUsd);
        continue;
      }
      const isLeadTurn = !evt.model.includes(" · ") || evt.model.endsWith(" · wrap-up");
      if (isLeadTurn) {
        liveTurns.set("lead", (liveTurns.get("lead") ?? 0) + 1);
        liveCost.set("lead", (liveCost.get("lead") ?? 0) + evt.costUsd);
      } else {
        const sep = evt.model.indexOf(" · ");
        const bracket = evt.model.indexOf(" [", sep + 3);
        const roleKey =
          sep >= 0
            ? (bracket > sep ? evt.model.slice(sep + 3, bracket) : evt.model.slice(sep + 3))
                .trim()
                .toLowerCase()
            : "";
        const target = roleLookup.get(roleKey);
        if (target) {
          liveTurns.set(target.id, (liveTurns.get(target.id) ?? 0) + 1);
          liveCost.set(target.id, (liveCost.get(target.id) ?? 0) + evt.costUsd);
        }
      }
    } else if (evt.kind === "tool_call") {
      const workerId = typeof evt.args._workerId === "string" ? evt.args._workerId : null;
      const target = workerId
        ? nodes.get(workerId)
        : ((typeof evt.args._worker === "string"
            ? roleLookup.get(evt.args._worker.split(" (")[0]?.toLowerCase() ?? "")
            : undefined) ?? leadNode);
      if (!target) continue;
      liveTools.set(target.id, (liveTools.get(target.id) ?? 0) + 1);
      if (target.status === "running") {
        target.activity = `Last tool · ${evt.tool}`;
      }
    }
  }

  for (const node of nodes.values()) {
    node.turns = Math.max(node.turns, liveTurns.get(node.id) ?? 0);
    node.toolCalls = Math.max(node.toolCalls, liveTools.get(node.id) ?? 0);
    node.costUsd = Math.max(node.costUsd, liveCost.get(node.id) ?? 0);
  }

  for (const node of nodes.values()) {
    if (node.id === "lead") {
      continue;
    }
    const parent = (node.parentId ? nodes.get(node.parentId) : undefined) ?? leadNode;
    parent.children.push(node);
  }

  return leadNode;
}

interface PositionedNode {
  readonly node: AgentNode;
  readonly col: number;
  readonly x: number; // left edge of pill in px
  readonly y: number; // vertical center of pill in px
  readonly pillW: number;
  readonly hiddenChildren: number;
}

interface FlowEdge {
  readonly id: string;
  readonly fromId: string;
  readonly toId: string;
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
  readonly status: AgentNode["status"];
}

type DensityMode = "comfortable" | "compact" | "dense";

function countVisible(node: AgentNode, collapsed: ReadonlySet<string>): number {
  if (collapsed.has(node.id) || node.children.length === 0) {
    return 1;
  }
  return 1 + node.children.reduce((sum, c) => sum + countVisible(c, collapsed), 0);
}

function countAllWorkers(node: AgentNode): { total: number; running: number } {
  let total = node.id === "lead" ? 0 : 1;
  let running = node.id !== "lead" && node.status === "running" ? 1 : 0;
  for (const child of node.children) {
    const sub = countAllWorkers(child);
    total += sub.total;
    running += sub.running;
  }
  return { total, running };
}

function collectLineage(root: AgentNode, targetId: string | null): ReadonlySet<string> {
  if (!targetId) {
    return new Set();
  }
  const parents = new Map<string, string | null>();
  const childrenMap = new Map<string, readonly AgentNode[]>();
  const walk = (n: AgentNode, p: string | null) => {
    parents.set(n.id, p);
    childrenMap.set(n.id, n.children);
    for (const c of n.children) {
      walk(c, n.id);
    }
  };
  walk(root, null);

  const active = new Set<string>();
  let cur: string | null | undefined = targetId;
  while (cur) {
    active.add(cur);
    cur = parents.get(cur);
  }
  const addDesc = (id: string) => {
    for (const c of childrenMap.get(id) ?? []) {
      active.add(c.id);
      addDesc(c.id);
    }
  };
  addDesc(targetId);
  return active;
}

function layoutHorizontalTree(
  root: AgentNode,
  collapsed: ReadonlySet<string>,
  containerWidth: number,
): {
  readonly density: DensityMode;
  readonly nodes: readonly PositionedNode[];
  readonly edges: readonly FlowEdge[];
  readonly colXs: readonly number[];
  readonly width: number;
  readonly height: number;
  readonly maxDepth: number;
} {
  const totalVisible = countVisible(root, collapsed);
  const density: DensityMode =
    totalVisible <= 4 ? "comfortable" : totalVisible <= 8 ? "compact" : "dense";

  const measureDepth = (node: AgentNode, depth: number): number => {
    if (collapsed.has(node.id) || node.children.length === 0) {
      return depth;
    }
    let deepest = depth;
    for (const c of node.children) {
      deepest = Math.max(deepest, measureDepth(c, depth + 1));
    }
    return deepest;
  };
  const maxCol = measureDepth(root, 0);
  const cols = maxCol + 1;

  const rowH = density === "comfortable" ? 54 : density === "compact" ? 40 : 34;
  const colGap = density === "dense" ? 64 : 76;
  const padX = 12;
  const padY = 12;

  const minPillW = density === "comfortable" ? 228 : density === "compact" ? 220 : 216;
  const maxPillW = 290;
  const available = containerWidth > 0 ? containerWidth - padX * 2 - maxCol * colGap : 0;
  const pillW =
    available > 0
      ? Math.round(Math.max(minPillW, Math.min(maxPillW, available / cols)))
      : Math.max(minPillW, 252);

  const positioned: PositionedNode[] = [];
  const edges: FlowEdge[] = [];
  let nextLeafRow = 0;

  function place(node: AgentNode, col: number): PositionedNode {
    const isCollapsed = collapsed.has(node.id);
    const visibleChildren = isCollapsed ? [] : node.children;
    const x = padX + col * (pillW + colGap);

    let y: number;
    const placedChildren: PositionedNode[] = [];
    if (visibleChildren.length === 0) {
      y = padY + nextLeafRow * rowH + rowH / 2;
      nextLeafRow += 1;
    } else {
      for (const child of visibleChildren) {
        placedChildren.push(place(child, col + 1));
      }
      const firstY = placedChildren[0]?.y ?? padY;
      const lastY = placedChildren.at(-1)?.y ?? firstY;
      y = (firstY + lastY) / 2;
    }

    const item: PositionedNode = {
      node,
      col,
      x,
      y,
      pillW,
      hiddenChildren: isCollapsed ? node.children.length : 0,
    };
    positioned.push(item);

    for (const child of placedChildren) {
      edges.push({
        id: `${node.id}->${child.node.id}`,
        fromId: node.id,
        toId: child.node.id,
        x1: item.x + item.pillW,
        y1: item.y,
        x2: child.x,
        y2: child.y,
        status: child.node.status,
      });
    }
    return item;
  }

  place(root, 0);

  const colXs = Array.from({ length: cols }, (_, c) => padX + c * (pillW + colGap));
  const width = padX * 2 + cols * pillW + maxCol * colGap;
  const height = Math.max(rowH + padY * 2, nextLeafRow * rowH + padY * 2);

  return { density, nodes: positioned, edges, colXs, width, height, maxDepth: maxCol };
}

const MODE_SHORT: Record<AgentNode["mode"], string> = {
  lead: "owner",
  manager: "manager",
  read_only: "read",
  coder: "code",
  verify: "verify",
};

const DEPTH_LABELS = ["Run owner", "Delegated work", "Subtasks"] as const;

interface FleetGraphProps {
  readonly session: SessionRecord | null;
  readonly fleetTopology?: FleetTopology;
  readonly selectedFilter: AgentTraceFilter | null;
  readonly desktopAction?: (agentId: string) => ReactNode;
  readonly onSelectFilter: (filter: AgentTraceFilter | null) => void;
}

export function FleetGraph({
  session,
  fleetTopology,
  selectedFilter,
  desktopAction,
  onSelectFilter,
}: FleetGraphProps) {
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [containerWidth, setContainerWidth] = useState(0);
  const canvasHostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const el = canvasHostRef.current;
    if (!el) {
      return;
    }
    const update = () => setContainerWidth(Math.floor(el.clientWidth));
    update();
    if (typeof ResizeObserver === "undefined") {
      return;
    }
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const tree = useMemo(
    () => (session ? buildDelegationTree(session, fleetTopology) : null),
    [session, fleetTopology],
  );
  const layout = useMemo(
    () => (tree ? layoutHorizontalTree(tree, collapsed, containerWidth) : null),
    [tree, collapsed, containerWidth],
  );
  const focusId = hoveredId ?? selectedFilter?.id ?? null;
  const activeLineage = useMemo(
    () => (tree && focusId ? collectLineage(tree, focusId) : null),
    [tree, focusId],
  );

  if (!tree || !layout || !session) {
    return null;
  }

  const counts = countAllWorkers(tree);
  const selectedNode =
    (selectedFilter ? layout.nodes.find((n) => n.node.id === selectedFilter.id)?.node : null) ??
    null;
  const hoveredNode =
    (hoveredId ? layout.nodes.find((n) => n.node.id === hoveredId)?.node : null) ?? null;
  const inspectedNode = selectedNode ?? hoveredNode ?? tree;
  const activeAgent = fleetTopology?.agents.find((a) => a.id === inspectedNode.agentId);

  function toggleCollapse(id: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  const pillHeight = layout.density === "comfortable" ? 44 : layout.density === "compact" ? 32 : 28;

  return (
    <div className="rounded-[10px] border border-[var(--border)] bg-[var(--bg)] px-4 py-3.5">
      {/* Height-locked, non-wrapping top header & legend (hovering never shifts canvas below) */}
      <div className="flex items-center justify-between gap-3 border-b border-[var(--border)] pb-2.5">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3
              className="truncate text-[13px] font-semibold text-[var(--ink)]"
              title={tree.taskPreview ?? tree.role}
            >
              {tree.taskPreview ?? tree.role}
            </h3>
            {counts.total > 0 ? (
              <span className="tabular-nums shrink-0 text-[12px] text-[var(--muted)]">
                {counts.total} delegated{counts.running > 0 ? ` · ${counts.running} running` : ""}
              </span>
            ) : null}
          </div>
        </div>

        <div className="flex shrink-0 items-center gap-3 text-[11.5px] text-[var(--muted)]">
          <span className="hidden items-center gap-1.5 sm:inline-flex">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--live)]" />
            Running
          </span>
          <span className="hidden items-center gap-1.5 sm:inline-flex">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--muted)]" />
            Finished
          </span>
          <span className="hidden items-center gap-1.5 sm:inline-flex">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--danger)]" />
            Failed
          </span>
          {selectedFilter ? (
            <button
              type="button"
              onClick={() => onSelectFilter(null)}
              title={`Clear filter: ${selectedFilter.role}`}
              className="inline-flex max-w-[180px] items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--sidebar)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--ink)] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
            >
              <span className="truncate">{selectedFilter.role}</span>
              <X className="h-3 w-3 shrink-0" />
            </button>
          ) : null}
        </div>
      </div>

      {/* Horizontal flow canvas (smooth Bezier ribbons + adaptive-density interactive nodes) */}
      <div ref={canvasHostRef} className="overflow-x-auto pt-2.5">
        {/* Depth stage column headers */}
        <div
          className="relative mb-1 flex text-[11px] font-medium text-[var(--muted)]"
          style={{ width: layout.width }}
        >
          {layout.colXs.map((x, col) => (
            <span
              key={DEPTH_LABELS[col] ?? `Depth ${col}`}
              style={{ left: x }}
              className="absolute top-0"
            >
              {DEPTH_LABELS[col] ?? `Depth ${col}`}
            </span>
          ))}
          <span className="invisible">Stage</span>
        </div>

        <div className="relative" style={{ width: layout.width, height: layout.height }}>
          {/* Smooth horizontal cubic Bezier flow curves */}
          <svg
            aria-hidden="true"
            width={layout.width}
            height={layout.height}
            className="pointer-events-none absolute inset-0 overflow-visible"
          >
            {layout.edges.map((edge) => {
              const midX = (edge.x1 + edge.x2) / 2;
              const d = `M ${edge.x1} ${edge.y1} C ${midX} ${edge.y1}, ${midX} ${edge.y2}, ${edge.x2} ${edge.y2}`;
              const isHighlighted =
                !activeLineage || (activeLineage.has(edge.fromId) && activeLineage.has(edge.toId));
              const isRunning = edge.status === "running";
              const isFailed = edge.status === "failed";
              const stroke = isRunning
                ? "var(--accent)"
                : isFailed
                  ? "var(--danger)"
                  : activeLineage && isHighlighted
                    ? "var(--ink-secondary)"
                    : "var(--border-strong)";
              return (
                <path
                  key={edge.id}
                  d={d}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={isHighlighted ? (isRunning ? 2.25 : 1.75) : 1.25}
                  strokeOpacity={isHighlighted ? (isRunning ? 0.92 : 0.8) : 0.28}
                  strokeLinecap="round"
                  className="transition-[stroke-opacity,stroke-width] duration-150"
                />
              );
            })}
          </svg>

          {/* Interactive horizontal agent pills */}
          {layout.nodes.map(({ node, x, y, pillW, hiddenChildren }) => {
            const isSelected = selectedFilter?.id === node.id;
            const isInLineage = !activeLineage || activeLineage.has(node.id);
            const hasChildren = node.children.length > 0;
            const isCollapsed = collapsed.has(node.id);
            const isRunning = node.status === "running";
            const isFailed = node.status === "failed" || node.verdict === "fail";

            return (
              <div
                key={node.id}
                style={{
                  left: x,
                  top: y - pillHeight / 2,
                  width: pillW,
                  height: pillHeight,
                }}
                className={`absolute flex items-center transition-opacity duration-150 ${
                  isInLineage ? "opacity-100" : "opacity-50"
                }`}
              >
                <button
                  type="button"
                  aria-pressed={isSelected}
                  title={`${node.role} · ${node.model}`}
                  onMouseEnter={() => setHoveredId(node.id)}
                  onMouseLeave={() => setHoveredId((cur) => (cur === node.id ? null : cur))}
                  onFocus={() => setHoveredId(node.id)}
                  onBlur={() => setHoveredId((cur) => (cur === node.id ? null : cur))}
                  onClick={() =>
                    onSelectFilter(
                      isSelected ? null : { id: node.id, role: node.role, mode: node.mode },
                    )
                  }
                  className={`pressable flex h-full min-w-0 flex-1 items-center gap-2 rounded-[8px] border px-2.5 text-left transition-colors duration-150 ${
                    isSelected
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                      : isRunning
                        ? "border-[var(--border-strong)] bg-[var(--bg)] hover:border-[var(--accent)]"
                        : "border-[var(--border)] bg-[var(--sidebar)] hover:border-[var(--border-strong)] hover:bg-[var(--bg)]"
                  }`}
                >
                  <span
                    aria-label={isRunning ? "Running" : isFailed ? "Failed" : "Finished"}
                    className={`inline-block h-2 w-2 shrink-0 rounded-full ${
                      isRunning
                        ? "bg-[var(--live)]"
                        : isFailed
                          ? "bg-[var(--danger)]"
                          : "bg-[var(--muted)]"
                    }`}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center justify-between gap-1.5">
                      <span
                        className={`truncate font-medium text-[var(--ink)] ${
                          layout.density === "dense" ? "text-[12px]" : "text-[12.5px]"
                        }`}
                      >
                        {node.role}
                      </span>
                      {layout.density === "compact" ? (
                        <span className="tabular-nums shrink-0 text-[10.5px] text-[var(--muted)]">
                          {node.turns}t{node.costUsd > 0 ? ` · $${node.costUsd.toFixed(4)}` : ""}
                        </span>
                      ) : layout.density === "dense" ? (
                        <span className="tabular-nums shrink-0 text-[10.5px] text-[var(--muted)]">
                          {node.turns}t
                        </span>
                      ) : null}
                    </div>
                    {layout.density === "comfortable" ? (
                      <div className="tabular-nums mt-0.5 flex items-center gap-1.5 text-[11px] text-[var(--muted)]">
                        <span>{MODE_SHORT[node.mode]}</span>
                        <span>·</span>
                        <span>{node.model}</span>
                        <span>·</span>
                        <span>
                          {node.turns}t/{node.toolCalls}c
                        </span>
                        {node.costUsd > 0 ? <span>· ${node.costUsd.toFixed(4)}</span> : null}
                      </div>
                    ) : null}
                  </div>
                </button>

                {hasChildren && node.id !== "lead" ? (
                  <button
                    type="button"
                    aria-label={
                      isCollapsed
                        ? `Expand ${node.children.length} sub-workers`
                        : "Collapse sub-workers"
                    }
                    onClick={(e) => {
                      e.stopPropagation();
                      toggleCollapse(node.id);
                    }}
                    className="ml-1 inline-flex h-5 shrink-0 items-center gap-0.5 rounded-[5px] border border-[var(--border)] bg-[var(--bg)] px-1 text-[10.5px] font-medium text-[var(--muted)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
                  >
                    {isCollapsed ? (
                      <>
                        <ChevronRight className="h-3 w-3" />
                        <span className="tabular-nums">{hiddenChildren}</span>
                      </>
                    ) : (
                      <ChevronDown className="h-3 w-3" />
                    )}
                  </button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>

      {/* Stable footer below canvas: inspecting or hovering an agent never shifts pills above */}
      <div className="mt-2.5 min-h-[54px] border-t border-[var(--border)] pt-2.5">
        <div className="space-y-1.5">
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2 gap-y-0.5">
              <span className="text-[12.5px] font-semibold text-[var(--ink)]">
                {inspectedNode.role}
              </span>
              <span className="font-mono-code text-[11.5px] text-[var(--muted)]">
                {inspectedNode.model}
              </span>
              <span className="text-[11.5px] text-[var(--muted)]">
                · {MODE_SHORT[inspectedNode.mode]}
                {inspectedNode.verdict ? ` · ${inspectedNode.verdict}` : ""}
              </span>
            </div>
            <div className="tabular-nums flex shrink-0 items-center gap-2 text-[11.5px] text-[var(--muted)]">
              <span>
                {inspectedNode.turns} {inspectedNode.turns === 1 ? "turn" : "turns"} ·{" "}
                {inspectedNode.toolCalls} {inspectedNode.toolCalls === 1 ? "tool" : "tools"}
                {inspectedNode.costUsd > 0 ? ` · $${inspectedNode.costUsd.toFixed(4)}` : ""}
              </span>
              {activeAgent?.status === "active" ? desktopAction?.(activeAgent.id) : null}
              {selectedNode ? (
                <button
                  type="button"
                  onClick={() => onSelectFilter(null)}
                  className="font-medium text-[var(--ink-secondary)] underline-offset-2 hover:text-[var(--ink)] hover:underline"
                >
                  Clear filter
                </button>
              ) : null}
            </div>
          </div>
          {activeAgent ? (
            <p className="text-[12px] leading-[1.45] text-[var(--muted)]">{activeAgent.role}</p>
          ) : null}
          {selectedNode ? (
            <div className="space-y-1">
              {selectedNode.taskPreview && selectedNode.id !== "lead" ? (
                <ExpandableText
                  key={`${selectedNode.id}-task`}
                  text={`Task: ${selectedNode.taskPreview}`}
                  maxLines={2}
                  className="text-[12px] leading-[1.45] text-[var(--muted)]"
                />
              ) : null}
              <ExpandableText
                key={`${selectedNode.id}-activity`}
                text={selectedNode.activity}
                maxLines={3}
                className="text-[12.5px] leading-[1.5] text-[var(--ink-secondary)]"
              />
            </div>
          ) : (
            <p className="line-clamp-2 text-[12px] leading-[1.45] text-[var(--ink-secondary)]">
              {inspectedNode.activity}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
