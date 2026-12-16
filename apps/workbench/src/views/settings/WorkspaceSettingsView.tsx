import type { Crew, ModelRoute, OrgMember, SandboxPool } from "@horizon/core";
import { useState } from "react";
import type { ControlPlane, InviteRole } from "../../api/controlPlane";
import { PageHeader } from "../../components/PageHeader";
import { StatusDot } from "../../components/StatusDot";
import { Tabs } from "../../components/Tabs";
import type { Connection } from "../onboarding/setupFlow";
import { useHostInfo } from "../shared/useHostInfo";
import { AccessPanel } from "./AccessPanel";
import { ModelsPanel } from "./ModelsPanel";
import { PoolBoard } from "./PoolBoard";

type SettingsTab = "sandboxes" | "models" | "access";

interface WorkspaceSettingsViewProps {
  readonly crews: readonly Crew[];
  readonly pools: readonly SandboxPool[];
  readonly defaultPoolId: string;
  readonly routes: readonly ModelRoute[];
  readonly members: readonly OrgMember[];
  readonly orgTeams: readonly string[];
  readonly activeUserId?: string;
  readonly activeUserRole?: InviteRole;
  readonly activeUserTeams?: readonly string[];
  readonly controlPlaneUrl: string;
  readonly onAssign: (crewId: string, poolId: string) => void;
  readonly onSetDefault: (poolId: string) => void;
  readonly onPoolAdded: (pool: SandboxPool) => void;
  readonly onMemberAdded?: (member: OrgMember, teams: readonly string[]) => void;
  readonly onMemberUpdated?: (member: OrgMember, teams: readonly string[]) => void;
  readonly onMemberRemoved?: (memberId: string) => void;
  readonly onMembersImported?: (members: readonly OrgMember[], teams: readonly string[]) => void;
  readonly onTeamsChanged?: (teams: readonly string[]) => void;
  readonly api: ControlPlane;
  readonly connection: Connection;
  readonly apiBase: string;
  readonly onRerunSetup: () => void;
  readonly onPreviewInvite: () => void;
}

export function WorkspaceSettingsView(props: WorkspaceSettingsViewProps) {
  const [tab, setTab] = useState<SettingsTab>("sandboxes");
  const host = useHostInfo(props.api, props.connection);
  const offline = props.connection !== "live";
  return (
    <div className="mx-auto w-full max-w-[1080px] px-8 pt-8 pb-16">
      <PageHeader
        title="Workspace settings"
        description="Set up once for the whole org. Crews run on the default sandbox and share these models and connectors unless a crew overrides them."
      />
      <div className="mt-5 flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-[var(--border)] py-2.5 text-[13px]">
        <span className="flex min-w-0 flex-1 items-center gap-2 text-[var(--ink-secondary)]">
          <StatusDot tone={props.connection === "live" ? "live" : "idle"} />
          {props.connection === "live" ? (
            <>
              Connected to{" "}
              <code className="font-mono-code text-[12px] text-[var(--ink)]">
                {props.apiBase || location.origin}
              </code>
            </>
          ) : props.connection === "probing" ? (
            "Looking for the control plane…"
          ) : (
            <>
              Preview mode. Run{" "}
              <code className="font-mono-code text-[12px] text-[var(--ink)]">horizon start</code> to
              sync.
            </>
          )}
        </span>
        <button
          type="button"
          onClick={props.onRerunSetup}
          className="text-[var(--ink)] hover:underline"
        >
          Run setup again
        </button>
        <button
          type="button"
          onClick={props.onPreviewInvite}
          disabled={props.connection !== "live"}
          className="text-[var(--ink)] hover:underline disabled:text-[var(--muted)] disabled:no-underline"
        >
          Preview teammate invite
        </button>
      </div>
      <div className="mt-6">
        <Tabs
          label="Workspace settings sections"
          active={tab}
          onChange={setTab}
          tabs={[
            { id: "sandboxes", label: "Sandboxes", count: props.pools.length },
            { id: "models", label: "Models" },
            { id: "access", label: "Connectors & team" },
          ]}
        />
      </div>
      <div className="mt-8">
        {tab === "sandboxes" ? (
          <PoolBoard
            crews={props.crews}
            pools={props.pools}
            defaultPoolId={props.defaultPoolId}
            providers={host.providers}
            api={props.api}
            offline={offline}
            controlPlaneUrl={props.controlPlaneUrl}
            onAssign={props.onAssign}
            onSetDefault={props.onSetDefault}
            onPoolAdded={props.onPoolAdded}
          />
        ) : null}
        {tab === "models" ? (
          <ModelsPanel
            routes={props.routes}
            rows={host.rows}
            doctor={host.doctor}
            api={props.api}
            offline={offline}
            onRecheck={host.recheck}
            onVerified={host.verify}
          />
        ) : null}
        {tab === "access" ? (
          <AccessPanel
            crews={props.crews}
            members={props.members}
            orgTeams={props.orgTeams}
            activeUserId={props.activeUserId}
            activeUserRole={props.activeUserRole}
            activeUserTeams={props.activeUserTeams}
            api={props.api}
            offline={offline}
            doctor={host.doctor}
            team={props.orgTeams[0] ?? props.members[0]?.team ?? "general"}
            orgUrl={props.controlPlaneUrl}
            onMemberAdded={props.onMemberAdded}
            onMemberUpdated={props.onMemberUpdated}
            onMemberRemoved={props.onMemberRemoved}
            onMembersImported={props.onMembersImported}
            onTeamsChanged={props.onTeamsChanged}
          />
        ) : null}
      </div>
    </div>
  );
}
