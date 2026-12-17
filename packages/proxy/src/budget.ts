export class BudgetExceededError extends Error {
  readonly runId: string;
  readonly spentUsd: number;
  readonly reservedUsd: number;
  readonly requestedUsd: number;
  readonly capUsd: number;

  constructor(params: {
    readonly runId: string;
    readonly spentUsd: number;
    readonly reservedUsd: number;
    readonly requestedUsd: number;
    readonly capUsd: number;
  }) {
    super(
      `Run ${params.runId} exceeded budget cap ($${params.capUsd.toFixed(4)}): ` +
        `spent=$${params.spentUsd.toFixed(4)}, reserved=$${params.reservedUsd.toFixed(4)}, ` +
        `requested=$${params.requestedUsd.toFixed(4)}`,
    );
    this.name = "BudgetExceededError";
    this.runId = params.runId;
    this.spentUsd = params.spentUsd;
    this.reservedUsd = params.reservedUsd;
    this.requestedUsd = params.requestedUsd;
    this.capUsd = params.capUsd;
  }
}

interface RunAccount {
  spentUsd: number;
  reservedUsd: number;
}

interface ReservationRecord {
  readonly runId: string;
  readonly amountUsd: number;
  settled: boolean;
}

/**
 * Atomic pre-flight reserve + post-call settle budget tracker.
 * Prevents concurrent in-flight LLM requests for the same run from racing past budgetCapUsd.
 */
export class BudgetLedger {
  private readonly accounts = new Map<string, RunAccount>();
  private readonly reservations = new Map<string, ReservationRecord>();
  private nextId = 1;

  reserve(runId: string, capUsd: number, estimatedMaxUsd: number): string {
    if (!Number.isFinite(estimatedMaxUsd) || estimatedMaxUsd < 0) {
      throw new Error("estimatedMaxUsd must be a non-negative finite number");
    }
    const account = this.getOrCreate(runId);
    // Small epsilon guards binary float representation (e.g. 0.1 + 0.2 > 0.3)
    const EPSILON = 1e-9;
    // A zero-cap capability permits tools only, even if a client estimates a free model call.
    if (
      capUsd <= 0 ||
      account.spentUsd + account.reservedUsd + estimatedMaxUsd > capUsd + EPSILON
    ) {
      throw new BudgetExceededError({
        runId,
        spentUsd: account.spentUsd,
        reservedUsd: account.reservedUsd,
        requestedUsd: estimatedMaxUsd,
        capUsd,
      });
    }
    account.reservedUsd += estimatedMaxUsd;
    const reservationId = `res_${this.nextId++}`;
    this.reservations.set(reservationId, {
      runId,
      amountUsd: estimatedMaxUsd,
      settled: false,
    });
    return reservationId;
  }

  settle(reservationId: string, actualCostUsd: number): void {
    const rec = this.reservations.get(reservationId);
    if (!rec || rec.settled) {
      return;
    }
    rec.settled = true;
    const account = this.getOrCreate(rec.runId);
    account.reservedUsd = Math.max(0, account.reservedUsd - rec.amountUsd);
    account.spentUsd += Math.max(0, actualCostUsd);
    this.reservations.delete(reservationId);
  }

  release(reservationId: string): void {
    const rec = this.reservations.get(reservationId);
    if (!rec || rec.settled) {
      return;
    }
    rec.settled = true;
    const account = this.getOrCreate(rec.runId);
    account.reservedUsd = Math.max(0, account.reservedUsd - rec.amountUsd);
    this.reservations.delete(reservationId);
  }

  snapshot(runId: string): { readonly spentUsd: number; readonly reservedUsd: number } {
    const account = this.accounts.get(runId);
    return {
      spentUsd: account?.spentUsd ?? 0,
      reservedUsd: account?.reservedUsd ?? 0,
    };
  }

  private getOrCreate(runId: string): RunAccount {
    let account = this.accounts.get(runId);
    if (!account) {
      account = { spentUsd: 0, reservedUsd: 0 };
      this.accounts.set(runId, account);
    }
    return account;
  }
}
