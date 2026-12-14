export type FleetPolicyCode =
  | "max_depth_exceeded"
  | "max_spawns_exceeded"
  | "privilege_escalation"
  | "budget_exceeded";

export class FleetPolicyError extends Error {
  readonly code: FleetPolicyCode;

  constructor(code: FleetPolicyCode, message: string) {
    super(message);
    this.name = "FleetPolicyError";
    this.code = code;
  }
}

export interface FleetLimits {
  readonly maxConcurrent: number;
  readonly maxTotalSpawns: number;
  readonly maxDepth: number;
}

export interface FleetCapability {
  readonly runId: string;
  readonly allowedTools: readonly string[];
  readonly depth: number;
}

export interface SpawnRequest {
  readonly role: string;
  readonly task: string;
  readonly requestedTools: readonly string[];
  readonly budgetUsd: number;
}

export interface SpawnExecution<T> {
  readonly output: T;
  readonly actualCostUsd: number;
}

export interface SpawnRecord<T = unknown> {
  readonly childRunId: string;
  readonly role: string;
  readonly depth: number;
  readonly allowedTools: readonly string[];
  readonly budgetCarvedUsd: number;
  readonly actualCostUsd: number;
  readonly latencyMs: number;
  readonly output: T;
}

export interface FleetKernel {
  spawn<T>(
    parent: FleetCapability,
    request: SpawnRequest,
    execute: (child: FleetCapability, budgetCapUsd: number) => Promise<SpawnExecution<T>>,
  ): Promise<SpawnRecord<T>>;
  remainingBudgetUsd(): number;
  spawnCount(): number;
}

/**
 * Universal OS-kernel-like spawning primitive for dynamic fleet orchestration.
 * Does NOT dictate which crewmates to spawn — only enforces physical safety rails:
 * max depth, total/concurrent ceilings, strict tool subset attenuation, and atomic budget carving.
 */
export function createFleetKernel(options: {
  readonly totalBudgetUsd: number;
  readonly limits: FleetLimits;
  readonly nowMs?: () => number;
  readonly onSpawn?: (record: SpawnRecord) => void;
}): FleetKernel {
  const nowMs = options.nowMs ?? (() => Date.now());
  let remainingBudget = options.totalBudgetUsd;
  let totalSpawns = 0;
  let activeCount = 0;
  const waiters: (() => void)[] = [];

  async function acquireSlot(): Promise<void> {
    if (activeCount < options.limits.maxConcurrent) {
      activeCount += 1;
      return;
    }
    await new Promise<void>((resolve) => waiters.push(resolve));
    activeCount += 1;
  }

  function releaseSlot(): void {
    activeCount -= 1;
    const next = waiters.shift();
    if (next) {
      next();
    }
  }

  return {
    async spawn<T>(
      parent: FleetCapability,
      request: SpawnRequest,
      execute: (child: FleetCapability, budgetCapUsd: number) => Promise<SpawnExecution<T>>,
    ): Promise<SpawnRecord<T>> {
      const nextDepth = parent.depth + 1;
      if (nextDepth > options.limits.maxDepth) {
        throw new FleetPolicyError(
          "max_depth_exceeded",
          `Spawn depth ${nextDepth} exceeds maxDepth ${options.limits.maxDepth}`,
        );
      }

      if (totalSpawns >= options.limits.maxTotalSpawns) {
        throw new FleetPolicyError(
          "max_spawns_exceeded",
          `Reached maxTotalSpawns ceiling (${options.limits.maxTotalSpawns})`,
        );
      }

      // Capability attenuation: child tools MUST be a strict subset of parent tools.
      const parentSet = new Set(parent.allowedTools);
      for (const tool of request.requestedTools) {
        if (!parentSet.has(tool)) {
          throw new FleetPolicyError(
            "privilege_escalation",
            `Cannot grant tool "${tool}" not held by parent ${parent.runId}`,
          );
        }
      }

      // Atomic budget carving before async execution begins.
      const EPSILON = 1e-9;
      if (request.budgetUsd < 0 || request.budgetUsd > remainingBudget + EPSILON) {
        throw new FleetPolicyError(
          "budget_exceeded",
          `Requested $${request.budgetUsd.toFixed(4)} exceeds remaining fleet budget $${remainingBudget.toFixed(4)}`,
        );
      }
      remainingBudget -= request.budgetUsd;
      totalSpawns += 1;
      const childRunId = `${parent.runId}_c${totalSpawns}`;

      await acquireSlot();
      const startedAt = nowMs();
      try {
        const childCap: FleetCapability = {
          runId: childRunId,
          allowedTools: [...request.requestedTools],
          depth: nextDepth,
        };
        const result = await execute(childCap, request.budgetUsd);
        const refund = Math.max(0, request.budgetUsd - Math.max(0, result.actualCostUsd));
        remainingBudget += refund;

        const record: SpawnRecord<T> = {
          childRunId,
          role: request.role,
          depth: nextDepth,
          allowedTools: childCap.allowedTools,
          budgetCarvedUsd: request.budgetUsd,
          actualCostUsd: result.actualCostUsd,
          latencyMs: Math.max(0, nowMs() - startedAt),
          output: result.output,
        };
        options.onSpawn?.(record);
        return record;
      } catch (err) {
        remainingBudget += request.budgetUsd;
        throw err;
      } finally {
        releaseSlot();
      }
    },

    remainingBudgetUsd: () => remainingBudget,
    spawnCount: () => totalSpawns,
  };
}
