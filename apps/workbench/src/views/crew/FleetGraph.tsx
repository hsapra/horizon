import type { SessionRecord, TraceEvent } from "@horizon/core";
import { GitBranch, ShieldCheck, Sparkles, Terminal, Wrench, X } from "lucide-react";
import { useMemo } from "react";

export interface AgentNode {
  readonly id: string; // "lead" or workerId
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
    if (evt.args._workerId === filter.id) {
      return true;
    }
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

export function buildDelegationTree(session: SessionRecord): AgentNode {
  const hasDecision = session.events.some((e) => e.kind === "decision");
  const isLiveRun = !hasDecision && Boolean(session.outcome?.summary?.startsWith("Running live"));

  const leadModel =
    session.events.find(
      (e): e is Extract<TraceEvent, { kind: "llm_turn" }> =>
        e.kind === "llm_turn" && (!e.model.includes(" · ") || e.model.endsWith(" · wrap-up")),
    )?.model ?? "lead";

  const nodes = new Map<string, MutableNode>();
  const leadNode: MutableNode = {
    id: "lead",
    parentId: null,
    role: "Lead Orchestrator",
    mode: "lead",
    depth: 0,
    model: leadModel.replace(" · wrap-up", ""),
    status: isLiveRun ? "running" : session.outcome?.passed === false ? "failed" : "completed",
    turns: 0,
    toolCalls: 0,
    costUsd: 0,
    activity: isLiveRun ? "Orchestrating cycle…" : (session.outcome?.summary ?? "Completed run"),
    children: [],
  };
  nodes.set("lead", leadNode);

  // 1. Build worker nodes from canonical worker_status lifecycle events
  for (const evt of session.events) {
    if (evt.kind !== "worker_status") {
      continue;
    }
    const existing = nodes.get(evt.workerId);
    if (!existing) {
      nodes.set(evt.workerId, {
        id: evt.workerId,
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

  // 2. Fallback for older recorded sessions without worker_status events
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
          activity: typeof w.output === "string" ? w.output.slice(0, 180) : "Completed",
          children: [],
        });
      }
    }
  }

  // 3. Tally live turns, tool calls, cost, and latest activity per node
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
      const target =
        (workerId ? nodes.get(workerId) : undefined) ??
        (typeof evt.args._worker === "string"
          ? roleLookup.get(evt.args._worker.split(" (")[0]?.toLowerCase() ?? "")
          : undefined) ??
        leadNode;
      liveTools.set(target.id, (liveTools.get(target.id) ?? 0) + 1);
      if (target.status === "running") {
        target.activity = `Running ${evt.tool}`;
      }
    }
  }

  for (const node of nodes.values()) {
    node.turns = Math.max(node.turns, liveTurns.get(node.id) ?? 0);
    node.toolCalls = Math.max(node.toolCalls, liveTools.get(node.id) ?? 0);
    node.costUsd = Math.max(node.costUsd, liveCost.get(node.id) ?? 0);
  }

  // 4. Attach parent -> child tree edges
  for (const node of nodes.values()) {
    if (node.id === "lead") {
      continue;
    }
    const parent = (node.parentId ? nodes.get(node.parentId) : undefined) ?? leadNode;
    parent.children.push(node);
  }

  return leadNode;
}

const MODE_META: Record<
  AgentNode["mode"],
  { readonly label: string; readonly icon: typeof Sparkles }
> = {
  lead: { label: "orchestrator", icon: Sparkles },
  manager: { label: "manager", icon: GitBranch },
  read_only: { label: "read-only", icon: Terminal },
  coder: { label: "coder", icon: Wrench },
  verify: { label: "verifier", icon: ShieldCheck },
};

function StatusIndicator({ status }: { readonly status: AgentNode["status"] }) {
  if (status === "running") {
    return (
      <span
        aria-label="Running"
        className="pulse-running inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--accent)]"
      />
    );
  }
  if (status === "failed") {
    return (
      <span
        aria-label="Failed"
        className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--danger)]"
      />
    );
  }
  return (
    <span
      aria-label="Completed"
      className="inline-block h-2 w-2 shrink-0 rounded-full bg-[var(--live)]"
    />
  );
}

function NodeCard({
  node,
  selectedId,
  onSelect,
}: {
  readonly node: AgentNode;
  readonly selectedId: string | null;
  readonly onSelect: (filter: AgentTraceFilter | null) => void;
}) {
  const isSelected = selectedId === node.id;
  const meta = MODE_META[node.mode];
  const Icon = meta.icon;
  const statusText =
    node.status === "running"
      ? "Running"
      : node.verdict === "pass"
        ? "Pass"
        : node.verdict === "fail"
          ? "Fail"
          : node.status === "failed"
            ? "Failed"
            : "Done";

  return (
    <button
      type="button"
      aria-pressed={isSelected}
      onClick={() =>
        onSelect(isSelected ? null : { id: node.id, role: node.role, mode: node.mode })
      }
      className={`pressable group flex w-[224px] shrink-0 flex-col rounded-[10px] border px-3 py-2.5 text-left transition-colors duration-150 ${
        isSelected
          ? "border-[var(--accent)] bg-[var(--accent-soft)]"
          : "border-[var(--border)] bg-[var(--bg)] hover:border-[var(--border-strong)] hover:bg-[var(--surface-subtle)]"
      }`}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex min-w-0 items-center gap-1.5">
          <StatusIndicator status={node.status} />
          <span className="truncate text-[13px] font-medium text-[var(--ink)]">{node.role}</span>
        </span>
        <span
          className={`shrink-0 text-[11px] font-medium ${
            node.status === "running"
              ? "text-[var(--accent-ink)]"
              : node.status === "failed" || node.verdict === "fail"
                ? "text-[var(--danger)]"
                : "text-[var(--live)]"
          }`}
        >
          {statusText}
        </span>
      </div>

      <div className="mt-1 flex items-center gap-1.5 text-[11.5px] text-[var(--muted)]">
        <Icon className="h-3 w-3 shrink-0" />
        <span>{meta.label}</span>
        <span>·</span>
        <span className="font-mono-code truncate text-[11px]">{node.model}</span>
      </div>

      <p className="mt-1.5 line-clamp-2 text-[12px] leading-snug text-[var(--ink-secondary)]">
        {node.activity}
      </p>

      <div className="tabular-nums mt-2 flex items-center gap-2 border-t border-[var(--border)] pt-1.5 text-[11px] text-[var(--muted)]">
        <span>
          {node.turns} {node.turns === 1 ? "turn" : "turns"}
        </span>
        <span>·</span>
        <span>
          {node.toolCalls} {node.toolCalls === 1 ? "tool" : "tools"}
        </span>
        {node.costUsd > 0 ? (
          <>
            <span>·</span>
            <span>${node.costUsd.toFixed(2)}</span>
          </>
        ) : null}
      </div>
    </button>
  );
}

function SubtreeBranch({
  node,
  selectedId,
  onSelect,
}: {
  readonly node: AgentNode;
  readonly selectedId: string | null;
  readonly onSelect: (filter: AgentTraceFilter | null) => void;
}) {
  const count = node.children.length;
  return (
    <div className="flex flex-col items-center">
      <NodeCard node={node} selectedId={selectedId} onSelect={onSelect} />
      {count > 0 ? (
        <div className="flex flex-col items-center">
          <div aria-hidden="true" className="h-5 w-px bg-[var(--border-strong)]" />
          <div className="flex flex-nowrap items-start justify-center">
            {node.children.map((child, idx) => (
              <div key={child.id} className="relative flex flex-col items-center px-2 pt-4">
                {count > 1 && idx > 0 ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute top-0 left-0 h-px w-1/2 bg-[var(--border-strong)]"
                  />
                ) : null}
                {count > 1 && idx < count - 1 ? (
                  <div
                    aria-hidden="true"
                    className="pointer-events-none absolute top-0 right-0 h-px w-1/2 bg-[var(--border-strong)]"
                  />
                ) : null}
                <div
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0 left-1/2 h-4 w-px -translate-x-1/2 bg-[var(--border-strong)]"
                />
                <SubtreeBranch node={child} selectedId={selectedId} onSelect={onSelect} />
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

interface FleetGraphProps {
  readonly session: SessionRecord | null;
  readonly selectedFilter: AgentTraceFilter | null;
  readonly onSelectFilter: (filter: AgentTraceFilter | null) => void;
}

function countWorkers(node: AgentNode): { total: number; running: number } {
  let total = node.id === "lead" ? 0 : 1;
  let running = node.id !== "lead" && node.status === "running" ? 1 : 0;
  for (const child of node.children) {
    const sub = countWorkers(child);
    total += sub.total;
    running += sub.running;
  }
  return { total, running };
}

export function FleetGraph({ session, selectedFilter, onSelectFilter }: FleetGraphProps) {
  const tree = useMemo(() => (session ? buildDelegationTree(session) : null), [session]);

  if (!tree || !session) {
    return null;
  }

  const counts = countWorkers(tree);

  return (
    <div className="rounded-[10px] border border-[var(--border)] bg-[var(--sidebar)] px-5 py-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] pb-3">
        <div>
          <h3 className="text-[12.5px] font-semibold text-[var(--ink)]">Live delegation graph</h3>
          <p className="mt-0.5 text-[12px] text-[var(--muted)]">
            {counts.total === 0
              ? "Only the Lead Orchestrator has run in this session. Spawned workers appear here automatically as it delegates."
              : `${counts.total} spawned ${counts.total === 1 ? "worker" : "workers"}${counts.running > 0 ? ` · ${counts.running} running now` : " · all finished"}. Click any agent to inspect its traces.`}
          </p>
        </div>
        <div className="flex items-center gap-3 text-[11.5px] text-[var(--muted)]">
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--accent)]" />
            Running
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--live)]" />
            Finished
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="inline-block h-2 w-2 rounded-full bg-[var(--danger)]" />
            Failed
          </span>
          {selectedFilter ? (
            <button
              type="button"
              onClick={() => onSelectFilter(null)}
              className="inline-flex items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 py-0.5 text-[11.5px] font-medium text-[var(--ink)] hover:bg-[var(--surface-hover)]"
            >
              <span>Filter: {selectedFilter.role}</span>
              <X className="h-3 w-3" />
            </button>
          ) : null}
        </div>
      </div>

      <div className="overflow-x-auto pt-4 pb-1">
        <div className="flex min-w-fit justify-center">
          <SubtreeBranch
            node={tree}
            selectedId={selectedFilter?.id ?? null}
            onSelect={onSelectFilter}
          />
        </div>
      </div>
    </div>
  );
}
