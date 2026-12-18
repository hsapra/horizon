import type { ResourceAmount } from "../core/amounts.js";
import {
  type GoalId,
  type GrantId,
  type PrincipalId,
  type UtcTimestamp,
  parseGrantId,
  parsePrincipalId,
  parseUtcTimestamp,
} from "../core/ids.js";
import type {
  CallerContext,
  CapabilityEffectClass,
  CompletionPolicy,
  DerivedGoalHealth,
  GoalContract,
  GoalRecord,
  Result,
  UnresolvedObligations,
  WorkAvailability,
} from "../core/types.js";
import {
  contractKey,
  deriveGoalHealth,
  deriveGoalWorkAvailability,
  listUnresolvedObligations,
} from "../kernel/state.js";
import type { BudgetEntry } from "../kernel/types.js";
import { type AcceptanceContractStore, createSqliteAcceptanceContractStore } from "./acceptance.js";
import {
  type ActivationStore,
  type WakeConditionRecord,
  createSqliteActivationStore,
} from "./activation-store.js";
import {
  type BoundedActivationResult,
  type KnowledgeContextSnippet,
  findActiveAgentGrant,
  runBoundedActivation,
} from "./agent-runner.js";
import type { HorizonRuntimeConfig } from "./config.js";
import { type CrewCoordinator, createSqliteCrewCoordinator } from "./crew-coordinator.js";
import { type TrustedDispatcher, createTrustedDispatcher } from "./dispatcher.js";
import { type ControlledEvolutionEngine, createSqliteEvolutionEngine } from "./evolution.js";
import { type CapabilityGateway, createCapabilityGateway } from "./gateway.js";
import { type ScopedKnowledgeStore, createSqliteKnowledgeStore } from "./knowledge.js";
import {
  type BoundedMetaOptimizerEngine,
  createSqliteMetaOptimizerEngine,
} from "./meta-optimizer.js";
import type { RuntimeModelProvider } from "./model-provider.js";
import { type OrganizationManager, createSqliteOrganizationManager } from "./organization.js";
import { type RecoveryReport, recoverOutstandingWork } from "./recovery.js";
import { type CapabilityRegistry, createCapabilityRegistry } from "./registry.js";
import {
  FAIL_CLOSED_SANDBOX_PROVIDER,
  type SandboxProvider,
  type SandboxProviderRegistry,
  createSandboxProviderRegistry,
} from "./sandbox-provider.js";
import { type SecretProvider, createInMemorySecretProvider } from "./secrets.js";
import { type SqliteOperationalStore, openSqliteOperationalStore } from "./sqlite-store.js";

export type ServiceLifecycleState = "stopped" | "starting" | "ready" | "degraded" | "draining";

export type RuntimeHealthStatus = {
  readonly status: ServiceLifecycleState;
  readonly tenantId: string;
  readonly deploymentMode: HorizonRuntimeConfig["deploymentMode"];
  readonly controlPlane: "none";
  readonly dbReadable: boolean;
  readonly schemaMigrations: readonly number[];
  readonly activeGoals: number;
  readonly unresolvedUnknownInvocations: number;
  readonly heldUnknownReservations: number;
  readonly pendingWakes: number;
  readonly inFlightActivations: number;
  readonly inferenceProviderKind: HorizonRuntimeConfig["inference"]["providerKind"];
  readonly inferenceModel: string;
  readonly sandboxProviderId: string;
  readonly sandboxCertified: boolean;
  readonly uptimeMs: number;
};

export type RuntimeDiagnosticsReport = {
  readonly health: RuntimeHealthStatus;
  readonly storage: {
    readonly kind: "sqlite";
    readonly dbPath: string;
    readonly backupDir?: string;
  };
  readonly registeredCapabilities: readonly { readonly id: string; readonly version: string }[];
  readonly secretProviderKind: string;
  readonly configuredSecretRefs: {
    readonly inference: readonly string[];
    readonly sandbox: readonly string[];
  };
  readonly lastRecoveryReport?: RecoveryReport;
};

export type GoalInspectionReport = {
  readonly goal: GoalRecord;
  readonly contract?: GoalContract;
  readonly health: DerivedGoalHealth;
  readonly workAvailability: WorkAvailability;
  readonly unresolvedObligations: UnresolvedObligations;
  readonly budgets: readonly BudgetEntry[];
  readonly invocationsCount: number;
  readonly activationsCount: number;
  readonly wakeConditions: readonly WakeConditionRecord[];
  readonly eventsCount: number;
};

export type CreateHorizonRuntimeServiceOptions = {
  readonly config: HorizonRuntimeConfig;
  readonly secretProvider?: SecretProvider;
  readonly sandboxRegistry?: SandboxProviderRegistry;
  readonly clock?: () => UtcTimestamp;
  readonly ownerCaller?: CallerContext;
  readonly executorCaller?: CallerContext;
};

export type HorizonRuntimeService = {
  readonly config: HorizonRuntimeConfig;
  readonly start: () => Promise<{
    readonly recovery: RecoveryReport;
    readonly health: RuntimeHealthStatus;
  }>;
  readonly shutdown: () => Promise<{
    readonly drainedCleanly: boolean;
    readonly remainingInFlight: number;
  }>;
  readonly getHealth: () => Promise<RuntimeHealthStatus>;
  readonly getDiagnostics: () => Promise<RuntimeDiagnosticsReport>;
  readonly registerCapabilities: (registerFn: (registry: CapabilityRegistry) => void) => void;
  readonly createGoal: (params: {
    readonly goalId: GoalId;
    readonly objective: string;
    readonly workspaceScope: string;
    readonly acceptanceRef: string;
    readonly completionPolicy: CompletionPolicy;
    readonly budgets: readonly ResourceAmount[];
    readonly startAsDraft: boolean;
    readonly defaultGrant?: {
      readonly grantId?: GrantId;
      readonly principalId?: PrincipalId;
      readonly allowedCapabilities: readonly string[];
      readonly allowedScopes: readonly string[];
      readonly allowedEffectClasses: readonly CapabilityEffectClass[];
    };
  }) => Result<{ readonly goal: GoalRecord; readonly grantId?: GrantId }>;
  readonly inspectGoal: (goalId: GoalId) => Result<GoalInspectionReport>;
  readonly transitionGoal: (params: {
    readonly goalId: GoalId;
    readonly toState: "active" | "paused";
    readonly reason: string;
  }) => Result<GoalRecord>;
  readonly cancelGoal: (params: {
    readonly goalId: GoalId;
    readonly reason: string;
  }) => Result<{ readonly goal: GoalRecord; readonly cancelledWakes: number }>;
  readonly runGoalActivation: (params: {
    readonly goalId: GoalId;
    readonly modelProvider: RuntimeModelProvider;
    readonly maxTurns?: number;
    readonly policyVersion?: string;
    readonly knowledgeSnippets?: readonly KnowledgeContextSnippet[];
  }) => Promise<BoundedActivationResult>;
  readonly backupStorage: (destPath: string) => Promise<void>;
  /** Direct accessors for started subsystems (throws if service not started). */
  readonly subsystems: () => {
    readonly store: SqliteOperationalStore;
    readonly registry: CapabilityRegistry;
    readonly gateway: CapabilityGateway;
    readonly dispatcher: TrustedDispatcher;
    readonly activationStore: ActivationStore;
    readonly acceptanceStore: AcceptanceContractStore;
    readonly organization: OrganizationManager;
    readonly crewCoordinator: CrewCoordinator;
    readonly knowledge: ScopedKnowledgeStore;
    readonly evolution: ControlledEvolutionEngine;
    readonly metaOptimizer: BoundedMetaOptimizerEngine;
    readonly sandboxProvider: SandboxProvider;
    readonly secretProvider: SecretProvider;
  };
};

function systemClockUtc(): UtcTimestamp {
  const ts = parseUtcTimestamp(new Date().toISOString());
  if (!ts) throw new Error("System clock produced invalid UTC timestamp.");
  return ts;
}

/**
 * Standalone, single-tenant Horizon V2 intelligence appliance runtime service.
 *
 * Cleanly separated from the CLI and independent of any centralized control plane:
 * - Explicit external configuration (`HorizonRuntimeConfig`)
 * - Scoped secrets (`SecretProvider`)
 * - Replaceable inference (`RuntimeModelProvider`) and sandbox (`SandboxProvider`)
 * - Startup crash recovery, health & sanitized diagnostics, and graceful shutdown drain
 */
export function createHorizonRuntimeService(
  options: CreateHorizonRuntimeServiceOptions,
): HorizonRuntimeService {
  const { config } = options;
  const clock = options.clock ?? systemClockUtc;
  const secretProvider = options.secretProvider ?? createInMemorySecretProvider();
  const sandboxRegistry = options.sandboxRegistry ?? createSandboxProviderRegistry();
  const ownerCaller: CallerContext = options.ownerCaller ?? {
    principalId: parsePrincipalId("appliance-owner") as PrincipalId,
    principalKind: "human_owner",
  };
  const executorCaller: CallerContext = options.executorCaller ?? {
    principalId: parsePrincipalId("appliance-executor") as PrincipalId,
    principalKind: "executor",
  };

  let lifecycle: ServiceLifecycleState = "stopped";
  let startedAtMs: number | undefined;
  let lastRecoveryReport: RecoveryReport | undefined;

  let store: SqliteOperationalStore | undefined;
  let registry: CapabilityRegistry = createCapabilityRegistry();
  let gateway: CapabilityGateway | undefined;
  let dispatcher: TrustedDispatcher | undefined;
  let activationStore: ActivationStore | undefined;
  let acceptanceStore: AcceptanceContractStore | undefined;
  let organization: OrganizationManager | undefined;
  let crewCoordinator: CrewCoordinator | undefined;
  let knowledge: ScopedKnowledgeStore | undefined;
  let evolution: ControlledEvolutionEngine | undefined;
  let metaOptimizer: BoundedMetaOptimizerEngine | undefined;

  const inFlightPromises = new Set<Promise<unknown>>();
  const pendingRegistrations: ((reg: CapabilityRegistry) => void)[] = [];

  function resolveSandboxProvider(): SandboxProvider {
    return sandboxRegistry.get(config.sandbox.providerId) ?? FAIL_CLOSED_SANDBOX_PROVIDER;
  }

  function requireStarted() {
    if (
      !store ||
      !gateway ||
      !dispatcher ||
      !activationStore ||
      !acceptanceStore ||
      !organization ||
      !crewCoordinator ||
      !knowledge ||
      !evolution ||
      !metaOptimizer ||
      lifecycle === "stopped"
    ) {
      throw new Error("HorizonRuntimeService is not started. Call start() first.");
    }
    return {
      store,
      registry,
      gateway,
      dispatcher,
      activationStore,
      acceptanceStore,
      organization,
      crewCoordinator,
      knowledge,
      evolution,
      metaOptimizer,
      sandboxProvider: resolveSandboxProvider(),
      secretProvider,
    };
  }

  async function getHealth(): Promise<RuntimeHealthStatus> {
    const sb = resolveSandboxProvider();
    const sbHealth = await sb.healthCheck(secretProvider);

    if (!store || !activationStore || lifecycle === "stopped") {
      return {
        status: "stopped",
        tenantId: config.tenantId,
        deploymentMode: config.deploymentMode,
        controlPlane: "none",
        dbReadable: false,
        schemaMigrations: [],
        activeGoals: 0,
        unresolvedUnknownInvocations: 0,
        heldUnknownReservations: 0,
        pendingWakes: 0,
        inFlightActivations: inFlightPromises.size,
        inferenceProviderKind: config.inference.providerKind,
        inferenceModel: config.inference.model,
        sandboxProviderId: sb.id,
        sandboxCertified: sbHealth.certified,
        uptimeMs: 0,
      };
    }

    const state = store.getState();
    let activeGoals = 0;
    let unresolvedUnknownInvocations = 0;
    let heldUnknownReservations = 0;
    for (const g of state.goals.values()) {
      if (g.lifecycleState === "active" || g.lifecycleState === "draft") activeGoals += 1;
    }
    for (const inv of state.invocations.values()) {
      if (inv.state === "unknown" || inv.state === "dispatching") {
        unresolvedUnknownInvocations += 1;
      }
    }
    for (const res of state.reservations.values()) {
      if (res.state === "held_unknown") heldUnknownReservations += 1;
    }
    const pendingWakes = activationStore.listWakeConditions(undefined, "pending").length;

    const computedStatus: ServiceLifecycleState =
      lifecycle === "draining"
        ? "draining"
        : unresolvedUnknownInvocations > 0 || heldUnknownReservations > 0
          ? "degraded"
          : "ready";

    return {
      status: computedStatus,
      tenantId: config.tenantId,
      deploymentMode: config.deploymentMode,
      controlPlane: "none",
      dbReadable: true,
      schemaMigrations: store.getAppliedMigrations(),
      activeGoals,
      unresolvedUnknownInvocations,
      heldUnknownReservations,
      pendingWakes,
      inFlightActivations: inFlightPromises.size,
      inferenceProviderKind: config.inference.providerKind,
      inferenceModel: config.inference.model,
      sandboxProviderId: sb.id,
      sandboxCertified: sbHealth.certified,
      uptimeMs: startedAtMs !== undefined ? Math.max(0, Date.now() - startedAtMs) : 0,
    };
  }

  return {
    config,

    registerCapabilities: (registerFn) => {
      if (store && lifecycle !== "stopped") {
        registerFn(registry);
      } else {
        pendingRegistrations.push(registerFn);
      }
    },

    start: async () => {
      if (lifecycle === "ready" || lifecycle === "degraded") {
        return {
          recovery: lastRecoveryReport ?? {
            recoveredUnknownIds: [],
            stillQueuedIds: [],
            unresolvedUnknownIds: [],
            heldUnknownReservationIds: [],
          },
          health: await getHealth(),
        };
      }
      lifecycle = "starting";
      startedAtMs = Date.now();

      store = openSqliteOperationalStore({ dbPath: config.storage.dbPath, nowIso: clock });
      registry = createCapabilityRegistry();
      for (const fn of pendingRegistrations) {
        fn(registry);
      }
      gateway = createCapabilityGateway({ store, registry, clock });
      dispatcher = createTrustedDispatcher({
        store,
        registry,
        gateway,
        executorCaller,
        clock,
      });
      activationStore = createSqliteActivationStore(store.db);
      acceptanceStore = createSqliteAcceptanceContractStore(store.db);
      organization = createSqliteOrganizationManager({ store, db: store.db });
      knowledge = createSqliteKnowledgeStore({ store, db: store.db });
      evolution = createSqliteEvolutionEngine({ store, db: store.db });
      crewCoordinator = createSqliteCrewCoordinator({
        store,
        db: store.db,
        organization,
        activationStore,
        evolution,
      });
      metaOptimizer = createSqliteMetaOptimizerEngine({ store, db: store.db });

      lastRecoveryReport = await recoverOutstandingWork({ store, executorCaller, clock });
      activationStore.triggerDueWakeConditions({ now: clock() });

      lifecycle =
        lastRecoveryReport.unresolvedUnknownIds.length > 0 ||
        lastRecoveryReport.heldUnknownReservationIds.length > 0
          ? "degraded"
          : "ready";

      return {
        recovery: lastRecoveryReport,
        health: await getHealth(),
      };
    },

    shutdown: async () => {
      if (lifecycle === "stopped" || !store) {
        lifecycle = "stopped";
        return { drainedCleanly: true, remainingInFlight: 0 };
      }

      lifecycle = "draining";
      let drainedCleanly = true;

      if (inFlightPromises.size > 0) {
        const allDone = Promise.allSettled([...inFlightPromises]).then(() => true);
        if (config.shutdownGracePeriodMs > 0) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(false), config.shutdownGracePeriodMs);
            timer.unref();
          });
          drainedCleanly = await Promise.race([allDone, timeout]);
          if (timer) clearTimeout(timer);
        } else {
          drainedCleanly = false;
        }
      }

      const remainingInFlight = inFlightPromises.size;
      store.close();
      store = undefined;
      gateway = undefined;
      dispatcher = undefined;
      activationStore = undefined;
      acceptanceStore = undefined;
      organization = undefined;
      crewCoordinator = undefined;
      knowledge = undefined;
      evolution = undefined;
      metaOptimizer = undefined;
      lifecycle = "stopped";
      startedAtMs = undefined;

      return { drainedCleanly, remainingInFlight };
    },

    getHealth,

    getDiagnostics: async () => {
      const health = await getHealth();
      return {
        health,
        storage: {
          kind: config.storage.kind,
          dbPath: config.storage.dbPath,
          ...(config.storage.backupDir ? { backupDir: config.storage.backupDir } : {}),
        },
        registeredCapabilities: registry.listMetadata().map((c) => ({
          id: c.id,
          version: c.version,
        })),
        secretProviderKind: secretProvider.kind,
        configuredSecretRefs: {
          inference: secretProvider.listScopedRefs("inference"),
          sandbox: secretProvider.listScopedRefs("sandbox"),
        },
        ...(lastRecoveryReport ? { lastRecoveryReport } : {}),
      };
    },

    createGoal: (p) => {
      const s = requireStarted();
      if (lifecycle === "draining") {
        return {
          ok: false,
          error: { code: "GOAL_NOT_EXECUTABLE", message: "Service is draining for shutdown." },
        };
      }
      const created = s.store.applyCommand({
        kind: "CreateGoal",
        caller: ownerCaller,
        now: clock(),
        goalId: p.goalId,
        objective: p.objective,
        workspaceScope: p.workspaceScope,
        acceptanceRef: p.acceptanceRef,
        completionPolicy: p.completionPolicy,
        budgets: p.budgets,
        startAsDraft: p.startAsDraft,
      });
      if (!created.ok) return created;

      let issuedGrantId: GrantId | undefined;
      if (p.defaultGrant) {
        const grantId =
          p.defaultGrant.grantId ?? (parseGrantId(`grant-${p.goalId}-agent`) as GrantId);
        const principalId =
          p.defaultGrant.principalId ?? (parsePrincipalId("agent-default") as PrincipalId);
        const granted = s.store.applyCommand({
          kind: "IssueGrant",
          caller: ownerCaller,
          now: clock(),
          grantId,
          goalId: p.goalId,
          principalId,
          allowedCapabilities: p.defaultGrant.allowedCapabilities,
          allowedScopes: p.defaultGrant.allowedScopes,
          allowedEffectClasses: p.defaultGrant.allowedEffectClasses,
        });
        if (!granted.ok) return granted;
        issuedGrantId = grantId;
      }

      const goal = s.store.getState().goals.get(p.goalId);
      if (!goal) {
        return { ok: false, error: { code: "NOT_FOUND", message: `Goal "${p.goalId}" missing.` } };
      }
      return {
        ok: true,
        value: { goal, ...(issuedGrantId ? { grantId: issuedGrantId } : {}) },
      };
    },

    inspectGoal: (goalId) => {
      const s = requireStarted();
      const state = s.store.getState();
      const goal = state.goals.get(goalId);
      if (!goal) {
        return { ok: false, error: { code: "NOT_FOUND", message: `Goal "${goalId}" not found.` } };
      }
      const now = clock();
      const contract = state.contracts.get(contractKey(goalId, goal.contractVersion));
      return {
        ok: true,
        value: {
          goal,
          ...(contract ? { contract } : {}),
          health: deriveGoalHealth(state, goalId),
          workAvailability: deriveGoalWorkAvailability(state, goalId, now),
          unresolvedObligations: listUnresolvedObligations(state, goalId),
          budgets: [...state.budgetLedger.values()].filter((b) => b.goalId === goalId),
          invocationsCount: s.store.listInvocationTraces(goalId).length,
          activationsCount: s.activationStore.listActivations(goalId).length,
          wakeConditions: s.activationStore.listWakeConditions(goalId),
          eventsCount: s.store.getEvents().filter((e) => e.goalId === goalId).length,
        },
      };
    },

    transitionGoal: (p) => {
      const s = requireStarted();
      const goal = s.store.getState().goals.get(p.goalId);
      if (!goal) {
        return {
          ok: false,
          error: { code: "NOT_FOUND", message: `Goal "${p.goalId}" not found.` },
        };
      }
      const res = s.store.applyCommand({
        kind: "TransitionGoal",
        caller: ownerCaller,
        now: clock(),
        goalId: p.goalId,
        expectedVersion: goal.version,
        toState: p.toState,
        reason: p.reason,
      });
      if (!res.ok) return res;
      const updated = s.store.getState().goals.get(p.goalId);
      if (!updated) {
        return { ok: false, error: { code: "NOT_FOUND", message: `Goal "${p.goalId}" missing.` } };
      }
      return { ok: true, value: updated };
    },

    cancelGoal: (p) => {
      const s = requireStarted();
      const goal = s.store.getState().goals.get(p.goalId);
      if (!goal) {
        return {
          ok: false,
          error: { code: "NOT_FOUND", message: `Goal "${p.goalId}" not found.` },
        };
      }
      const res = s.store.applyCommand({
        kind: "CancelGoal",
        caller: ownerCaller,
        now: clock(),
        goalId: p.goalId,
        expectedVersion: goal.version,
        reason: p.reason,
      });
      if (!res.ok) return res;
      const cancelledWakes = s.activationStore.cancelGoalWakeConditions(p.goalId);
      const updated = s.store.getState().goals.get(p.goalId);
      if (!updated) {
        return { ok: false, error: { code: "NOT_FOUND", message: `Goal "${p.goalId}" missing.` } };
      }
      return { ok: true, value: { goal: updated, cancelledWakes } };
    },

    runGoalActivation: async (p) => {
      if (lifecycle === "draining" || lifecycle === "stopped") {
        return {
          ok: false,
          code: "SERVICE_DRAINING",
          message: `Cannot start activation while service is "${lifecycle}".`,
        };
      }
      const s = requireStarted();
      const activeGrant = findActiveAgentGrant(s.store, p.goalId, clock());
      if (!activeGrant) {
        return {
          ok: false,
          code: "GRANT_INVALID",
          message: `No active grant available for goal "${p.goalId}".`,
        };
      }

      const promise = runBoundedActivation({
        store: s.store,
        activationStore: s.activationStore,
        gateway: s.gateway,
        dispatcher: s.dispatcher,
        modelProvider: p.modelProvider,
        ctx: {
          goalId: p.goalId,
          grantId: activeGrant.grantId,
          caller: { principalId: activeGrant.principalId, principalKind: "agent_worker" },
        },
        clock,
        ...(p.maxTurns !== undefined ? { maxTurns: p.maxTurns } : {}),
        ...(p.policyVersion ? { policyVersion: p.policyVersion } : {}),
        ...(p.knowledgeSnippets ? { knowledgeSnippets: p.knowledgeSnippets } : {}),
      });
      inFlightPromises.add(promise);
      try {
        return await promise;
      } finally {
        inFlightPromises.delete(promise);
      }
    },

    backupStorage: async (destPath) => {
      const s = requireStarted();
      await s.store.backupTo(destPath);
    },

    subsystems: requireStarted,
  };
}
