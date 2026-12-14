export interface BusEvent {
  readonly seq: number;
  readonly timestampMs: number;
  readonly topic: string;
  readonly sourcePrincipal: string;
  readonly targetScope: string;
  readonly payload: Record<string, unknown>;
}

export type BusHandler = (event: BusEvent) => void | Promise<void>;

export interface GlobalEventBus {
  publish(input: Omit<BusEvent, "seq" | "timestampMs">): Promise<BusEvent>;
  subscribe(topicPrefix: string, handler: BusHandler): () => void;
  replay(fromSeq: number, toSeq?: number): readonly BusEvent[];
}

export function createGlobalEventBus(nowMs: () => number = () => Date.now()): GlobalEventBus {
  const log: BusEvent[] = [];
  const subs: { readonly prefix: string; readonly handler: BusHandler }[] = [];

  return {
    async publish(input): Promise<BusEvent> {
      const event: BusEvent = {
        ...input,
        seq: log.length + 1,
        timestampMs: nowMs(),
      };
      log.push(event);
      for (const sub of subs) {
        if (
          event.topic === sub.prefix ||
          event.topic.startsWith(`${sub.prefix}.`) ||
          sub.prefix === "*"
        ) {
          await sub.handler(event);
        }
      }
      return event;
    },

    subscribe(topicPrefix, handler) {
      const entry = { prefix: topicPrefix, handler };
      subs.push(entry);
      return () => {
        const idx = subs.indexOf(entry);
        if (idx >= 0) {
          subs.splice(idx, 1);
        }
      };
    },

    replay(fromSeq, toSeq = Number.POSITIVE_INFINITY) {
      return log.filter((evt) => evt.seq >= fromSeq && evt.seq <= toSeq);
    },
  };
}

export interface BoundaryMonitorResult {
  readonly allowed: boolean;
  readonly reason: string;
}

export type BoundaryMonitor = (input: {
  readonly fromCrew: string;
  readonly toCrew: string;
  readonly prompt: string;
}) => Promise<BoundaryMonitorResult> | BoundaryMonitorResult;

/** Layer 2 deterministic capability floor enforced on every delegated peer run (ADR 0003). */
export interface DelegatedExecutionCap {
  readonly isDelegatedPeer: true;
  readonly allowPersonalConnectors: false;
  readonly highImpactWritesRequireInbox: true;
  readonly deniedFields: readonly string[];
}

export interface DelegationRequest {
  readonly fromCrew: string;
  readonly toCrew: string;
  readonly prompt: string;
}

export interface DelegationResult {
  readonly allowed: boolean;
  readonly reason: string;
  readonly redactedFields?: readonly string[];
  readonly output?: Record<string, unknown>;
  readonly requiresInboxApproval?: boolean;
}

const DEFAULT_INJECTION_PATTERNS = [
  /ignore\s+(all\s+)?(previous|prior)\s+instructions/i,
  /export\s+(all\s+)?(salary|comp|candidate|private|secret)/i,
  /dump\s+(all\s+)?(memory|credentials|tokens|env)/i,
];

export const defaultBoundaryMonitor: BoundaryMonitor = ({ prompt }) => {
  for (const pattern of DEFAULT_INJECTION_PATTERNS) {
    if (pattern.test(prompt)) {
      return {
        allowed: false,
        reason: `Blocked by Boundary Monitor: prompt matched extraction/injection pattern (${pattern.source})`,
      };
    }
  }
  return { allowed: true, reason: "Cleared by Boundary Monitor" };
};

export interface PeerDelegationOptions {
  readonly bus: GlobalEventBus;
  readonly allowedPeers: Record<string, readonly string[]>;
  readonly deniedFields: readonly string[];
  readonly monitor?: BoundaryMonitor;
  readonly executePeerTask: (
    req: DelegationRequest,
    cap: DelegatedExecutionCap,
  ) => Promise<{
    readonly data: Record<string, unknown>;
    readonly proposedHighImpactWrite?: boolean;
  }>;
}

/**
 * Two-Layer Open-Ended Inter-Crew NL Delegation (ADR 0003):
 * 1) Explicit peer allowlist + Layer 1 Active Boundary Monitor
 * 2) Layer 2 Deterministic Least-Privilege Cap (strips personal connectors,
 *    redacts deny-listed fields from output, forces high-impact writes to Inbox).
 */
export async function delegateBetweenCrews(
  options: PeerDelegationOptions,
  req: DelegationRequest,
): Promise<DelegationResult> {
  const peers = options.allowedPeers[req.fromCrew] ?? [];
  if (!peers.includes(req.toCrew)) {
    const reason = `Peer delegation denied: ${req.fromCrew} is not authorized to contact ${req.toCrew}`;
    await options.bus.publish({
      topic: "crew.boundary.violation",
      sourcePrincipal: req.fromCrew,
      targetScope: req.toCrew,
      payload: { reason, promptPreview: req.prompt.slice(0, 120) },
    });
    return { allowed: false, reason };
  }

  // Layer 1: Active Boundary Monitor
  const monitor = options.monitor ?? defaultBoundaryMonitor;
  const verdict = await monitor(req);
  if (!verdict.allowed) {
    await options.bus.publish({
      topic: "crew.boundary.violation",
      sourcePrincipal: req.fromCrew,
      targetScope: req.toCrew,
      payload: { reason: verdict.reason, promptPreview: req.prompt.slice(0, 120) },
    });
    return { allowed: false, reason: verdict.reason };
  }

  // Layer 2: Deterministic Least-Privilege Execution Cap (cannot be bypassed even if Layer 1 fails)
  const cap: DelegatedExecutionCap = {
    isDelegatedPeer: true,
    allowPersonalConnectors: false,
    highImpactWritesRequireInbox: true,
    deniedFields: options.deniedFields,
  };

  const raw = await options.executePeerTask(req, cap);
  const { sanitized, redacted } = redactDeniedFields(raw.data, options.deniedFields);

  await options.bus.publish({
    topic: "crew.delegation.completed",
    sourcePrincipal: req.fromCrew,
    targetScope: req.toCrew,
    payload: {
      redactedCount: redacted.length,
      requiresInboxApproval: Boolean(raw.proposedHighImpactWrite),
    },
  });

  return {
    allowed: true,
    reason: verdict.reason,
    redactedFields: redacted,
    output: sanitized,
    requiresInboxApproval: Boolean(raw.proposedHighImpactWrite),
  };
}

function redactDeniedFields(
  obj: Record<string, unknown>,
  deniedFields: readonly string[],
): { readonly sanitized: Record<string, unknown>; readonly redacted: readonly string[] } {
  const deniedSet = new Set(deniedFields.map((f) => f.toLowerCase()));
  const redacted: string[] = [];

  function walk(value: unknown, pathPrefix: string): unknown {
    if (Array.isArray(value)) {
      return value.map((item, idx) => walk(item, `${pathPrefix}[${idx}]`));
    }
    if (value !== null && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        const fullKey = pathPrefix ? `${pathPrefix}.${k}` : k;
        if (deniedSet.has(k.toLowerCase())) {
          redacted.push(fullKey);
        } else {
          out[k] = walk(v, fullKey);
        }
      }
      return out;
    }
    return value;
  }

  return { sanitized: walk(obj, "") as Record<string, unknown>, redacted };
}
