import type { AutonomyTier, CrewStatus, HorizonWorkbenchState } from "@horizon/core";
import type { OrgModelConfig, ReasoningEffort } from "./llm-adapter.js";

export type WorkspaceChatMode = "inspect" | "guide" | "configure";

export interface WorkspaceChatHistoryTurn {
  readonly role: "user" | "assistant";
  readonly content: string;
}

export interface WorkspaceChatAttachment {
  readonly name: string;
  readonly content: string;
  readonly truncated?: boolean;
}

export interface WorkspaceChatRequest {
  readonly message: string;
  readonly crewId?: string | null;
  readonly mode?: WorkspaceChatMode;
  readonly history?: readonly WorkspaceChatHistoryTurn[];
  readonly attachments?: readonly WorkspaceChatAttachment[];
}

export type WorkspaceChatAction =
  | { readonly type: "nudge_crew"; readonly crewId: string; readonly text: string }
  | {
      readonly type: "update_crew_status";
      readonly crewId: string;
      readonly status: "active" | "dry-run" | "paused";
    }
  | {
      readonly type: "update_crew_autonomy";
      readonly crewId: string;
      readonly autonomy: AutonomyTier;
    }
  | {
      readonly type: "update_crew_budget";
      readonly crewId: string;
      readonly dailyBudgetUsd: number;
    }
  | { readonly type: "add_crew_guardrail"; readonly crewId: string; readonly rule: string }
  | { readonly type: "remove_crew_guardrail"; readonly crewId: string; readonly rule: string }
  | { readonly type: "trigger_crew_run"; readonly crewId: string; readonly reason?: string }
  | { readonly type: "trigger_meta_loop"; readonly crewId: string }
  | {
      readonly type: "rollback_proposal";
      readonly crewId: string;
      readonly proposalId: string;
    }
  | {
      readonly type: "update_org_settings";
      readonly monthlyCapUsd?: number;
      readonly model?: string;
      readonly reasoningEffort?: ReasoningEffort;
      readonly speedMode?: "standard" | "fast";
      readonly defaultSandboxPoolId?: string;
    }
  | {
      readonly type: "resolve_inbox_item";
      readonly itemId: string;
      readonly decision: "approve" | "decline";
      readonly note?: string;
    };

export interface WorkspaceChatActionReceipt {
  readonly type: string;
  readonly label: string;
  readonly summary: string;
  readonly ok: boolean;
  readonly error?: string;
  readonly crewId?: string;
  readonly route?: string;
}

export interface WorkspaceChatReference {
  readonly label: string;
  readonly route: string;
}

export interface WorkspaceChatSnapshotSummary {
  readonly scope: "workspace" | "crew";
  readonly crewId: string | null;
  readonly crewName?: string;
  readonly crewsTotal: number;
  readonly runningCrews: number;
  readonly spentTodayUsd: number;
  readonly spentThisMonthUsd: number;
  readonly monthlyCapUsd: number;
  readonly openInboxCount: number;
  readonly pendingProposalsCount: number;
  readonly capturedAtMs: number;
}

export interface SnapshotToolCall {
  readonly tool: string;
  readonly target?: string;
  readonly ok: boolean;
  readonly durationMs?: number;
}

export interface SnapshotSessionSummary {
  readonly sessionId: string;
  readonly status: "passed" | "failed" | "running";
  readonly durationMs: number;
  readonly costUsd: number;
  readonly outcome?: string;
  readonly error?: string;
  readonly recentToolCalls: readonly SnapshotToolCall[];
}

export interface SnapshotLiveWorker {
  readonly workerId: string;
  readonly role: string;
  readonly mode: string;
  readonly depth: number;
  readonly status: "running" | "completed" | "failed";
  readonly elapsedSec: number;
  readonly taskPreview?: string;
  readonly summary?: string;
  readonly verdict?: "pass" | "fail";
}

export interface SnapshotLiveRun {
  readonly runId: string;
  readonly currentStep: number;
  readonly maxSteps: number;
  readonly elapsedSec: number;
  readonly activePhase: string;
  readonly workers: readonly SnapshotLiveWorker[];
  readonly recentTraceEvents: readonly string[];
}

export interface SnapshotWorkItem {
  readonly id: string;
  readonly title: string;
  readonly stage: string;
  readonly owner?: string;
  readonly blockers: readonly string[];
  readonly latestEvidence?: string;
  readonly prUrl?: string;
}

export interface SnapshotProgram {
  readonly id: string;
  readonly path: string;
  readonly kind: "script" | "program";
  readonly trigger: string;
  readonly status: string;
  readonly runCount: number;
  readonly lastError?: string;
}

export interface SnapshotCrewDetail {
  readonly id: string;
  readonly name: string;
  readonly status: "active" | "dry-run" | "paused";
  readonly autonomy: AutonomyTier;
  readonly harnessVersion: string;
  readonly dailyBudgetUsd: number;
  readonly spentTodayUsd: number;
  readonly sandboxPoolId: string;
  readonly goalHeadline: string;
  readonly progressSummary?: string;
  readonly nextStep?: string;
  readonly kpis: readonly {
    readonly label: string;
    readonly current: string;
    readonly target: string;
    readonly status: string;
  }[];
  readonly guardrails: readonly string[];
  readonly pausedGuardrails: readonly string[];
  readonly activeSteeringNudges: readonly string[];
  readonly liveRun: SnapshotLiveRun | null;
  readonly recentSessions: readonly SnapshotSessionSummary[];
  readonly planMd: string;
  readonly memoryMd: string;
  readonly workItems: readonly SnapshotWorkItem[];
  readonly persistentAgents: readonly {
    readonly id: string;
    readonly name: string;
    readonly role: string;
    readonly mode: string;
    readonly modelTier: string;
    readonly status: string;
  }[];
  readonly programs: readonly SnapshotProgram[];
}

export interface WorkspaceChatSnapshot {
  readonly capturedAtMs: number;
  readonly orgName: string;
  readonly scopedCrewId: string | null;
  readonly spentTodayTotalUsd: number;
  readonly spentThisMonthUsd: number;
  readonly monthlyCapUsd: number;
  readonly activeModel: {
    readonly provider: OrgModelConfig["provider"];
    readonly mode: OrgModelConfig["mode"];
    readonly model?: string;
    readonly reasoningEffort?: ReasoningEffort;
    readonly speedMode?: "standard" | "fast";
  };
  readonly defaultSandboxPoolId: string;
  readonly sandboxPools: readonly {
    readonly id: string;
    readonly name: string;
    readonly provider: string;
    readonly status: string;
    readonly capacityUsed: number;
    readonly capacityMax: number;
  }[];
  readonly openInbox: readonly {
    readonly id: string;
    readonly crewId: string;
    readonly crewName: string;
    readonly title: string;
    readonly kind: string;
    readonly guardrail?: string;
    readonly createdAt: string;
    readonly summary: string;
  }[];
  readonly metaProposals: readonly {
    readonly id: string;
    readonly crewId: string;
    readonly title: string;
    readonly status: string;
    readonly verdict: string;
    readonly targetFiles: readonly string[];
  }[];
  readonly orgConnectors: readonly {
    readonly id: string;
    readonly account?: string;
  }[];
  readonly mcpServers: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: string;
    readonly toolCount: number;
  }[];
  readonly personalConnectors: readonly {
    readonly provider: string;
    readonly email?: string;
    readonly label?: string;
    readonly services: readonly string[];
  }[];
  readonly crews: readonly SnapshotCrewDetail[];
  readonly summary: WorkspaceChatSnapshotSummary;
}

export type WorkspaceChatResult =
  | {
      readonly ok: true;
      readonly reply: string;
      readonly mode: WorkspaceChatMode;
      readonly crewId: string | null;
      readonly model: string;
      readonly executedActions: readonly WorkspaceChatActionReceipt[];
      readonly references: readonly WorkspaceChatReference[];
      readonly snapshotSummary: WorkspaceChatSnapshotSummary;
      readonly updatedState?: HorizonWorkbenchState;
    }
  | {
      readonly ok: false;
      readonly status: number;
      readonly error: "llm_unavailable" | "llm_error" | "crew_not_found";
      readonly message: string;
      readonly mode: WorkspaceChatMode;
      readonly crewId: string | null;
      readonly executedActions: readonly WorkspaceChatActionReceipt[];
      readonly references: readonly WorkspaceChatReference[];
      readonly snapshotSummary: WorkspaceChatSnapshotSummary;
    };

export const MAX_CHAT_ATTACHMENTS = 5;
export const MAX_CHAT_ATTACHMENT_BYTES = 24 * 1024;
const MAX_CHAT_HISTORY_TURNS = 16;

export function sanitizeWorkspaceChatAttachments(raw: unknown): readonly WorkspaceChatAttachment[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkspaceChatAttachment[] = [];
  for (const entry of raw) {
    if (out.length >= MAX_CHAT_ATTACHMENTS) {
      break;
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const name = typeof rec.name === "string" ? rec.name.trim().slice(0, 120) : "";
    const content = typeof rec.content === "string" ? rec.content : "";
    if (!name) {
      continue;
    }
    const buf = Buffer.from(content, "utf8");
    if (buf.byteLength > MAX_CHAT_ATTACHMENT_BYTES) {
      out.push({
        name,
        content: buf.subarray(0, MAX_CHAT_ATTACHMENT_BYTES).toString("utf8"),
        truncated: true,
      });
    } else {
      out.push({ name, content });
    }
  }
  return out;
}

export function sanitizeWorkspaceChatHistory(raw: unknown): readonly WorkspaceChatHistoryTurn[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: WorkspaceChatHistoryTurn[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const rec = entry as Record<string, unknown>;
    const role = rec.role === "user" || rec.role === "assistant" ? rec.role : null;
    const content = typeof rec.content === "string" ? rec.content.trim() : "";
    if (!role || !content) {
      continue;
    }
    out.push({ role, content: content.slice(0, 6_000) });
  }
  return out.slice(-MAX_CHAT_HISTORY_TURNS);
}

export function toWireStatus(status: CrewStatus): "active" | "dry-run" | "paused" {
  return status === "dry_run" ? "dry-run" : status;
}

export function parseCoreStatus(raw: unknown): CrewStatus | null {
  if (raw === "active" || raw === "paused") {
    return raw;
  }
  if (raw === "dry-run" || raw === "dry_run") {
    return "dry_run";
  }
  return null;
}
