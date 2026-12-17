import type { RuntimeStore } from "./store.js";

const DAY_MS = 24 * 60 * 60 * 1000;

export interface GoalObservation {
  readonly goalId: string;
  readonly current: number;
  readonly target: number;
  readonly direction?: "higher_is_better" | "lower_is_better";
  readonly guardrailBreached?: boolean;
}

export interface ReconcileDispatch {
  readonly goalId: string;
  readonly gap: number;
}

export interface ReconcileReport {
  readonly status: "dispatched" | "on_target" | "budget_paused" | "guardrail_paused";
  readonly rolling24hSpendUsd: number;
  readonly dailyBudgetUsd: number;
  readonly dispatched: readonly ReconcileDispatch[];
}

export interface GoalReconcilerOptions {
  readonly crewId: string;
  readonly dailyBudgetUsd: number;
  readonly maxDispatchesPerTick?: number;
  readonly store: RuntimeStore;
  readonly nowMs?: () => number;
  readonly observeGoals: () => Promise<readonly GoalObservation[]>;
  readonly dispatchWork: (item: ReconcileDispatch) => Promise<void>;
  readonly onBudgetPaused?: (spentUsd: number, dailyBudgetUsd: number) => void;
}

/**
 * Always-on Goal/KPI reconciliation loop (ADR 0001).
 * Observes live KPI progress against targets, proactively dispatches work to
 * close the largest gaps, and halts automatically when rolling 24h spend hits cap.
 */
export function createGoalReconciler(options: GoalReconcilerOptions): {
  tick(): Promise<ReconcileReport>;
} {
  const nowMs = options.nowMs ?? (() => Date.now());
  const maxDispatches = options.maxDispatchesPerTick ?? 3;

  return {
    async tick(): Promise<ReconcileReport> {
      const now = nowMs();
      const spent = options.store.spentSince(options.crewId, now - DAY_MS);

      if (spent >= options.dailyBudgetUsd) {
        options.onBudgetPaused?.(spent, options.dailyBudgetUsd);
        return {
          status: "budget_paused",
          rolling24hSpendUsd: spent,
          dailyBudgetUsd: options.dailyBudgetUsd,
          dispatched: [],
        };
      }

      const observations = await options.observeGoals();
      if (observations.some((obs) => obs.guardrailBreached)) {
        return {
          status: "guardrail_paused",
          rolling24hSpendUsd: spent,
          dailyBudgetUsd: options.dailyBudgetUsd,
          dispatched: [],
        };
      }
      const gaps = observations
        .map((obs) => ({
          goalId: obs.goalId,
          gap:
            obs.direction === "lower_is_better"
              ? obs.current - obs.target
              : obs.target - obs.current,
        }))
        .filter((item) => item.gap > 0)
        .sort((a, b) => b.gap - a.gap)
        .slice(0, maxDispatches);

      if (gaps.length === 0) {
        return {
          status: "on_target",
          rolling24hSpendUsd: spent,
          dailyBudgetUsd: options.dailyBudgetUsd,
          dispatched: [],
        };
      }

      for (const item of gaps) {
        await options.dispatchWork(item);
      }

      return {
        status: "dispatched",
        rolling24hSpendUsd: spent,
        dailyBudgetUsd: options.dailyBudgetUsd,
        dispatched: gaps,
      };
    },
  };
}
