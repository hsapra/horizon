import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type AgentHarnessSpec,
  type Crew,
  type FleetAgent,
  type FleetTopology,
  type PersistentAgentNode,
  type PlanAgent,
  buildStarterFleetTopology,
  parseAgentHarnessSpec,
  parseFleetTopologyJson,
  serializeFleetTopology,
  slugifyAgentId,
} from "@horizon/core";
import { type OrgModelConfig, resolveFleetModels } from "./llm-adapter.js";
import { boundHeadTail } from "./runner-helpers.js";

const MAX_AGENT_MEMORY_CHARS = 12_000;

export function fleetTopologyPath(crewDir: string): string {
  return join(crewDir, "fleet.json");
}

export function readFleetTopology(crewDir: string): FleetTopology | null {
  const file = fleetTopologyPath(crewDir);
  if (!existsSync(file)) {
    return null;
  }
  try {
    const parsed = parseFleetTopologyJson(readFileSync(file, "utf8"));
    return parsed.ok ? parsed.topology : null;
  } catch {
    return null;
  }
}

export function writeFleetTopology(crewDir: string, topology: FleetTopology): void {
  mkdirSync(crewDir, { recursive: true });
  writeFileSync(fleetTopologyPath(crewDir), serializeFleetTopology(topology), "utf8");
}

function loadDiskAgentSpecs(crewDir: string): readonly AgentHarnessSpec[] {
  const agentsDir = join(crewDir, "agents");
  if (!existsSync(agentsDir)) {
    return [];
  }
  const out: AgentHarnessSpec[] = [];
  for (const name of readdirSync(agentsDir).sort()) {
    if (!name.endsWith(".md")) {
      continue;
    }
    const full = join(agentsDir, name);
    try {
      out.push(parseAgentHarnessSpec(`agents/${name}`, readFileSync(full, "utf8")));
    } catch {
      // Ignore unreadable files.
    }
  }
  return out;
}

function renderStarterAgentMarkdown(node: PersistentAgentNode, customPrompt?: string): string {
  const body =
    customPrompt?.trim() ||
    [
      `You are the persistent **${node.name}** (\`${node.id}\`, mode \`${node.mode}\`) in this crew's fleet.`,
      `Primary responsibility: ${node.role}.`,
      "Maintain durable craft notes in your persistent agent memory via `agent.updateMemory` whenever you discover stable patterns, reliable verification methods, or failure pitfalls.",
    ].join("\n\n");
  return [
    "---",
    `name: ${node.name}`,
    `role: ${node.role}`,
    `tier: ${node.modelTier}`,
    `status: ${node.status}`,
    "---",
    body,
    "",
  ].join("\n");
}

/**
 * Ensures `crews/<slug>/fleet.json` and starter `agents/<id>.md` files exist on disk.
 * Never overwrites existing customized `fleet.json` or `agents/*.md` files.
 */
export function ensureCrewFleetTopology(
  crewDir: string,
  crew: Crew,
  starterAgents?: readonly PlanAgent[],
): FleetTopology {
  const existing = readFleetTopology(crewDir);
  const promptById = new Map<string, string>();
  for (const a of starterAgents ?? []) {
    if (a.prompt?.trim()) {
      promptById.set(slugifyAgentId(a.id || a.name), a.prompt.trim());
    }
  }

  let topology = existing ?? crew.fleet?.topology ?? null;
  if (!topology) {
    const diskSpecs = loadDiskAgentSpecs(crewDir);
    const fallbackStarters: readonly PlanAgent[] =
      starterAgents && starterAgents.length > 0
        ? starterAgents
        : (crew.fleet?.agents ?? []).map((a) => ({
            id: slugifyAgentId(a.name),
            name: a.name,
            role: a.role,
          }));
    topology = buildStarterFleetTopology({
      starterAgents: fallbackStarters,
      existingAgentSpecs: diskSpecs,
      strictRoster: true,
    });
  }

  if (!existing) {
    writeFleetTopology(crewDir, topology);
  }

  mkdirSync(join(crewDir, "memory", "agents"), { recursive: true });
  for (const agent of topology.agents) {
    const specFile = join(crewDir, agent.specPath);
    if (!existsSync(specFile)) {
      mkdirSync(dirname(specFile), { recursive: true });
      writeFileSync(specFile, renderStarterAgentMarkdown(agent, promptById.get(agent.id)), "utf8");
    }
  }

  return topology;
}

function safeAgentMemoryFile(
  crewDir: string,
  agent: Pick<PersistentAgentNode, "id" | "memoryPath">,
): string {
  const rel =
    agent.memoryPath && !agent.memoryPath.includes("..")
      ? agent.memoryPath.replace(/^\/+/, "")
      : `memory/agents/${slugifyAgentId(agent.id)}.md`;
  return join(crewDir, rel);
}

/** Reads a persistent agent's own cross-session craft memory (`memory/agents/<id>.md`). */
export function readAgentCraftMemory(
  crewDir: string,
  agent: Pick<PersistentAgentNode, "id" | "memoryPath">,
  maxChars = 4_000,
): string {
  const file = safeAgentMemoryFile(crewDir, agent);
  if (!existsSync(file)) {
    return "";
  }
  try {
    return boundHeadTail(readFileSync(file, "utf8"), maxChars, agent.memoryPath);
  } catch {
    return "";
  }
}

/** Appends or replaces durable craft memory for a persistent fleet agent (`memory/agents/<id>.md`). */
export function writeAgentCraftMemory(
  crewDir: string,
  agent: Pick<PersistentAgentNode, "id" | "memoryPath">,
  content: string,
  mode: "append" | "replace" = "append",
): number {
  const clean = content.trim();
  if (!clean) {
    return 0;
  }
  const file = safeAgentMemoryFile(crewDir, agent);
  mkdirSync(dirname(file), { recursive: true });
  let next = clean;
  if (mode === "append" && existsSync(file)) {
    const prev = readFileSync(file, "utf8").trim();
    next = prev ? `${prev}\n\n${clean}` : clean;
  }
  if (next.length > MAX_AGENT_MEMORY_CHARS) {
    const header = `# Persistent Agent Memory (${agent.id} — recent tail)\n\n`;
    next = `${header}${next.slice(-(MAX_AGENT_MEMORY_CHARS - header.length))}`;
  }
  writeFileSync(file, `${next}\n`, "utf8");
  return next.length;
}

/**
 * Syncs `crew.fleet.agents` and `crew.fleet.topology` directly from `fleet.json` without
 * clamping agent counts.
 */
export function syncCrewFleetFromTopology(
  crew: Crew,
  topology: FleetTopology,
  orgModel: OrgModelConfig,
): Crew {
  const fleetModels = resolveFleetModels(orgModel, crew.modelTier ?? "balanced");
  const priorByName = new Map(
    (crew.fleet?.agents ?? []).map((a) => [a.name.trim().toLowerCase(), a]),
  );
  const activeAgents: FleetAgent[] = topology.agents
    .filter((a) => a.status === "active")
    .map((a) => {
      const prior = priorByName.get(a.name.trim().toLowerCase());
      return {
        id: prior?.id ?? `${crew.id}/agent_${a.id}`,
        name: a.name,
        role: a.role,
        model: fleetModels[a.modelTier],
        costPerRunUsd: prior?.costPerRunUsd ?? 0.01,
      };
    });

  return {
    ...crew,
    fleet: {
      triggers: crew.fleet?.triggers ?? [],
      scripts: crew.fleet?.scripts ?? [],
      actions: crew.fleet?.actions ?? [],
      agents: activeAgents,
      topology,
    },
  };
}
