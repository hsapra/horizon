import { type HorizonWorkbenchState, crewStatus } from "@horizon/core";
import type { WorkspaceChatMode } from "../../api/controlPlane";

export type CommandCategoryId = "inspect" | "steer" | "configure";

export interface CommandSuggestion {
  readonly id: string;
  readonly label: string;
  readonly prompt: string;
  readonly mode: WorkspaceChatMode;
  readonly crewId?: string | null;
}

export interface CommandCategory {
  readonly id: CommandCategoryId;
  readonly title: string;
  readonly description: string;
  readonly defaultMode: WorkspaceChatMode;
}

export const COMMAND_CATEGORIES: readonly CommandCategory[] = [
  {
    id: "inspect",
    title: "Inspect",
    description: "Live runs, traces, spend & blockers",
    defaultMode: "inspect",
  },
  {
    id: "steer",
    title: "Steer & Fix",
    description: "Nudge crews, trigger runs, resolve Inbox",
    defaultMode: "guide",
  },
  {
    id: "configure",
    title: "Settings & Fleet",
    description: "Budgets, guardrails, autonomy & models",
    defaultMode: "configure",
  },
];

/**
 * Generates live-grounded prompt suggestions dynamically from the current workspace
 * state (real crews, active runs, open Inbox items, pending Meta-Loop proposals,
 * and sandbox pools).
 */
export function buildCategorySuggestions(
  state: HorizonWorkbenchState,
  categoryId: CommandCategoryId,
  scopedCrewId: string | null,
): readonly CommandSuggestion[] {
  const scopedCrew = scopedCrewId ? state.crews.find((c) => c.id === scopedCrewId) : undefined;
  const primaryCrew = scopedCrew ?? state.crews[0];
  const runningWork = scopedCrew
    ? state.workingNow.find((w) => w.crewId === scopedCrew.id)
    : state.workingNow[0];
  const runningCrew = runningWork
    ? state.crews.find((c) => c.id === runningWork.crewId)
    : undefined;
  const openInbox = state.inbox.filter(
    (i) => i.status === "open" && (!scopedCrew || i.crewId === scopedCrew.id),
  );
  const topInbox = openInbox[0];
  const pausedCrew = state.crews.find(
    (c) => crewStatus(c) === "paused" && (!scopedCrew || c.id === scopedCrew.id),
  );
  const promotedProposal = state.metaProposals.find(
    (p) => p.status === "promoted" && (!scopedCrew || p.crewId === scopedCrew.id),
  );

  if (categoryId === "inspect") {
    const list: CommandSuggestion[] = [];
    if (runningCrew) {
      list.push({
        id: "ins-running",
        label: `Inspect live run on ${runningCrew.name}`,
        prompt: `What exact step and tool calls is ${runningCrew.name} executing right now, and are any delegated workers blocked?`,
        mode: "inspect",
        crewId: runningCrew.id,
      });
    } else if (primaryCrew) {
      list.push({
        id: "ins-primary",
        label: `Summarize ${primaryCrew.name} plan, backlog & last run`,
        prompt: `Give me an exact breakdown of ${primaryCrew.name}'s current PLAN.md, active BACKLOG WorkItems, recent session tool calls, and today's spend.`,
        mode: "inspect",
        crewId: primaryCrew.id,
      });
    }
    if (openInbox.length > 0 && topInbox) {
      list.push({
        id: "ins-inbox",
        label: `Review ${openInbox.length} open Inbox ${openInbox.length === 1 ? "blocker" : "blockers"}`,
        prompt: `Summarize all open Inbox items${scopedCrew ? ` for ${scopedCrew.name}` : ""} — starting with "${topInbox.title}" — and explain which guardrail paused each one.`,
        mode: "inspect",
      });
    }
    list.push({
      id: "ins-spend",
      label: "Audit today's & monthly spend vs caps",
      prompt: scopedCrew
        ? `Compare ${scopedCrew.name}'s authoritative spend today against its daily budget cap and list the highest-cost recent sessions.`
        : "Compare every crew's authoritative today spend against daily caps and show total workspace monthly spend vs the org monthly cap.",
      mode: "inspect",
    });
    if (primaryCrew) {
      list.push({
        id: "ins-fleet",
        label: `Check persistent fleet & $0 programs${scopedCrew ? ` for ${scopedCrew.name}` : ""}`,
        prompt: scopedCrew
          ? `List ${scopedCrew.name}'s persistent fleet.json agents, $0 FleetPrograms, run counts, and any recent errors.`
          : "Which crews have persistent fleet agents or $0 FleetPrograms with recent errors or pending Meta-Loop proposals?",
        mode: "inspect",
      });
    }
    return list.slice(0, 4);
  }

  if (categoryId === "steer") {
    const list: CommandSuggestion[] = [];
    if (primaryCrew) {
      list.push({
        id: "steer-nudge",
        label: `Send a live steering nudge to ${primaryCrew.name}`,
        prompt: `Nudge ${primaryCrew.name} to focus first on the highest-priority open WorkItem and pause lower-priority cleanup until verified.`,
        mode: "guide",
        crewId: primaryCrew.id,
      });
      list.push({
        id: "steer-run",
        label: `Trigger an immediate run on ${primaryCrew.name}`,
        prompt: `Trigger an immediate run on ${primaryCrew.name} to check for new events and advance its active plan.`,
        mode: "guide",
        crewId: primaryCrew.id,
      });
    }
    if (topInbox) {
      list.push({
        id: "steer-inbox",
        label: `Approve or decline "${topInbox.title}"`,
        prompt: `Review Inbox item "${topInbox.title}" (${topInbox.id}) and approve it with a brief note if it satisfies guardrails.`,
        mode: "guide",
      });
    }
    if (pausedCrew) {
      list.push({
        id: "steer-resume",
        label: `Resume paused crew ${pausedCrew.name}`,
        prompt: `Set ${pausedCrew.name} back to active status so it resumes scheduled cycles.`,
        mode: "guide",
        crewId: pausedCrew.id,
      });
    } else if (primaryCrew) {
      list.push({
        id: "steer-dry-run",
        label: `Switch ${primaryCrew.name} to dry-run mode`,
        prompt: `Switch ${primaryCrew.name} to dry-run status so it drafts changes without sending external writes.`,
        mode: "guide",
        crewId: primaryCrew.id,
      });
    }
    return list.slice(0, 4);
  }

  // configure
  const list: CommandSuggestion[] = [];
  if (primaryCrew) {
    const currentCap = primaryCrew.dailyBudgetUsd ?? 25;
    const nextCap = Math.min(1000, Math.max(10, Math.round(currentCap * 1.5)));
    list.push({
      id: "cfg-budget",
      label: `Adjust ${primaryCrew.name} daily cap ($${currentCap} → $${nextCap})`,
      prompt: `Update ${primaryCrew.name}'s daily budget cap to $${nextCap}/day.`,
      mode: "configure",
      crewId: primaryCrew.id,
    });
    list.push({
      id: "cfg-guardrail",
      label: `Add a guardrail to ${primaryCrew.name}`,
      prompt: `Add a guardrail to ${primaryCrew.name}: "Always route external customer messages through Inbox approval first."`,
      mode: "configure",
      crewId: primaryCrew.id,
    });
  }
  list.push({
    id: "cfg-org-model",
    label: "Update workspace monthly cap or model speed",
    prompt:
      "Update org workspace settings to set reasoning effort to medium and speed mode to fast while keeping the current monthly spend cap.",
    mode: "configure",
  });
  if (promotedProposal) {
    list.push({
      id: "cfg-rollback",
      label: `Roll back promoted patch "${promotedProposal.title}"`,
      prompt: `Roll back promoted Meta-Loop proposal ${promotedProposal.id} ("${promotedProposal.title}") and confirm the restored harness version.`,
      mode: "configure",
      crewId: promotedProposal.crewId,
    });
  } else if (primaryCrew) {
    list.push({
      id: "cfg-meta",
      label: `Run Meta-Loop optimization on ${primaryCrew.name}`,
      prompt: `Trigger a replay-gated Meta-Loop optimization cycle for ${primaryCrew.name} based on its recorded sessions.`,
      mode: "configure",
      crewId: primaryCrew.id,
    });
  }
  return list.slice(0, 4);
}
