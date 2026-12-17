import {
  type Crew,
  type CrewStatus,
  type HorizonWorkbenchState,
  type SessionRecord,
  type SessionThread,
  crewMode,
  crewStatus,
} from "@horizon/core";
import { useState } from "react";
import type { ControlPlane, InviteRole } from "../../api/controlPlane";
import { CrewEmblem, MODE_LABEL } from "../../components/CrewEmblem";
import { Tabs } from "../../components/Tabs";
import { CREW_TAB_LABEL, type CrewTab } from "../../shell/route";
import { type ControlsActions, ControlsTab } from "./ControlsTab";
import { HowItRunsTab } from "./HowItRunsTab";
import { LiveTab } from "./LiveTab";
import { StatusMenu } from "./StatusMenu";

export interface CrewActions extends ControlsActions {
  readonly onStatus: (status: CrewStatus) => void;
  readonly onNudge: (text: string) => void;
  readonly onClearNudge: (text: string) => void;
  readonly onTarget: (metricId: string, target: string) => void;
  readonly onOpenInboxItem: (itemId: string) => void;
  readonly onOpenThread: (threadId: string) => void;
  readonly onOpenInChat?: () => void;
  readonly onNewThread: () => void | Promise<void>;
  readonly onQuickChat: (text: string) => void | Promise<void>;
  readonly onRollbackPatch: (proposalId: string) => void;
  readonly onRollbackCanary: (canaryId: string) => void;
  readonly onRunNow: () => void | Promise<void>;
  readonly onRunMetaLoop: () => void | Promise<void>;
  readonly onLoadSessions?: () => Promise<readonly SessionRecord[]>;
}

interface CrewViewProps {
  readonly state: HorizonWorkbenchState;
  readonly crew: Crew;
  readonly tab: CrewTab;
  readonly threads: readonly SessionThread[];
  readonly activeUserId: string;
  readonly activeUserRole: InviteRole;
  readonly onTabChange: (tab: CrewTab) => void;
  readonly actions: CrewActions;
  readonly api?: ControlPlane;
  readonly offline?: boolean;
  readonly traceRevision?: number;
}

export function CrewView({
  state,
  crew,
  tab,
  threads,
  activeUserId,
  activeUserRole,
  onTabChange,
  actions,
  api,
  offline = false,
  traceRevision = 0,
}: CrewViewProps) {
  const [focusSessionId, setFocusSessionId] = useState<string | null>(null);
  const status = crewStatus(crew);
  const waiting = state.inbox.filter(
    (i) => i.crewId === crew.id && i.status === "open" && i.pausedBy,
  );
  const ownerMember = crew.ownerId
    ? state.orgMembers.find((m) => m.id === crew.ownerId)
    : undefined;
  const isOwner = Boolean(crew.ownerId && crew.ownerId === activeUserId);
  const isAdmin = activeUserRole === "admin";
  const isUnowned = !crew.ownerId?.trim();
  const canSteer = isOwner;
  const canPause = isOwner || isAdmin;
  const canArchive = isOwner || isAdmin;
  const canAssignOwner = isOwner || (isAdmin && isUnowned);

  function openTraces(sessionId?: string) {
    setFocusSessionId(sessionId ?? null);
    onTabChange("runs");
  }

  return (
    <div className="mx-auto w-full max-w-[1080px] px-4 pt-7 pb-16 sm:px-8">
      <header className="flex flex-wrap items-start gap-4">
        <CrewEmblem crew={crew} size={40} />
        <div className="min-w-0 flex-1">
          <h1 className="text-[19px] font-semibold tracking-[-0.01em]">{crew.name}</h1>
          <p className="tabular-nums mt-0.5 text-[13px] text-[var(--muted)]">
            {MODE_LABEL[crewMode(crew)]}
            {ownerMember ? ` · Owner: ${ownerMember.name}` : " · Unowned"}
            {(crew.channels?.length ?? 0) > 0 ? ` · ${crew.channels?.join(", ")}` : ""}
          </p>
        </div>
        <StatusMenu
          crew={crew}
          onChange={actions.onStatus}
          canSteer={canSteer}
          canPause={canPause}
        />
      </header>

      {status !== "active" ? (
        <p className="mt-4 flex items-center justify-between gap-4 border-y border-[var(--border)] py-2 text-[13px] text-[var(--ink-secondary)]">
          <span>
            {status === "paused"
              ? canSteer
                ? "Paused. Nothing runs until you resume."
                : ownerMember
                  ? `Paused. Only ${ownerMember.name} can resume.`
                  : "Paused. Assign an owner before resuming."
              : "Dry run. It drafts everything and sends nothing."}
          </span>
          {canSteer ? (
            <button
              type="button"
              onClick={() => actions.onStatus("active")}
              className="shrink-0 font-medium text-[var(--ink)] hover:underline"
            >
              {status === "paused" ? "Resume" : "Go active"}
            </button>
          ) : null}
        </p>
      ) : null}

      <div className="glass-sheet mt-6">
        <div className="overflow-x-auto">
          <Tabs
            label={`${crew.name} sections`}
            active={tab}
            onChange={onTabChange}
            tabs={[
              { id: "live", label: CREW_TAB_LABEL.live, count: waiting.length || undefined },
              { id: "controls", label: CREW_TAB_LABEL.controls },
              { id: "runs", label: CREW_TAB_LABEL.runs },
            ]}
          />
        </div>
        <div className="mt-6">
          {tab === "live" ? (
            <LiveTab
              crew={crew}
              waiting={waiting}
              running={state.workingNow.filter((w) => w.crewId === crew.id)}
              upcoming={state.upcoming.filter((u) => u.crewId === crew.id)}
              threads={threads}
              canSteer={canSteer}
              {...(ownerMember ? { ownerName: ownerMember.name } : {})}
              onNudge={actions.onNudge}
              onClearNudge={actions.onClearNudge}
              onTarget={actions.onTarget}
              onOpenInboxItem={actions.onOpenInboxItem}
              onOpenThread={actions.onOpenThread}
              {...(actions.onOpenInChat ? { onOpenInChat: actions.onOpenInChat } : {})}
              onNewThread={actions.onNewThread}
              onQuickChat={actions.onQuickChat}
              onRunNow={actions.onRunNow}
              onViewTraces={() => openTraces()}
              onInspectSession={(sessionId) => openTraces(sessionId)}
            />
          ) : null}
          {tab === "controls" ? (
            <ControlsTab
              crew={crew}
              crews={state.crews}
              members={state.orgMembers}
              pools={state.sandboxPools}
              defaultPoolId={state.defaultSandboxPoolId}
              scenarios={state.refiningScenarios.filter((s) => s.crewId === crew.id)}
              canSteer={canSteer}
              canAssignOwner={canAssignOwner}
              canArchive={canArchive}
              isAdmin={isAdmin}
              {...(api ? { api } : {})}
              offline={offline}
              actions={actions}
            />
          ) : null}
          {tab === "runs" ? (
            <HowItRunsTab
              crew={crew}
              artifacts={state.artifacts.filter((a) => a.crewId === crew.id)}
              proposals={state.metaProposals.filter((p) => p.crewId === crew.id)}
              replayCases={(state.replayCases ?? []).filter((c) => c.crewId === crew.id)}
              canSteer={canSteer}
              onRollbackPatch={actions.onRollbackPatch}
              onRollbackCanary={actions.onRollbackCanary}
              onRunMetaLoop={actions.onRunMetaLoop}
              {...(focusSessionId ? { initialSessionId: focusSessionId } : {})}
              {...(actions.onLoadSessions ? { onLoadSessions: actions.onLoadSessions } : {})}
              traceRevision={traceRevision}
            />
          ) : null}
        </div>
      </div>
    </div>
  );
}
