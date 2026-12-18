import type { Crew, ModelRoute, OrgMember, SandboxPool } from "@horizon/core";
import { Check } from "lucide-react";
import { useEffect, useState } from "react";
import type { ControlPlane, InviteRole } from "../../api/controlPlane";
import {
  BACKDROP_OPTIONS,
  type BackdropPreset,
  useBackdropPreference,
} from "../../components/AmbientBackdrop";
import { PageHeader } from "../../components/PageHeader";
import { StatusDot } from "../../components/StatusDot";
import { Tabs } from "../../components/Tabs";
import type { SettingsTab } from "../../shell/route";
import type { Connection } from "../onboarding/setupFlow";
import type { HostInfo } from "../shared/useHostInfo";
import { AccessPanel } from "./AccessPanel";
import { ModelsPanel } from "./ModelsPanel";
import { PoolBoard } from "./PoolBoard";

interface WorkspaceSettingsViewProps {
  readonly initialTab?: SettingsTab;
  readonly crews: readonly Crew[];
  readonly pools: readonly SandboxPool[];
  readonly defaultPoolId: string;
  readonly routes: readonly ModelRoute[];
  readonly members: readonly OrgMember[];
  readonly orgTeams: readonly string[];
  readonly activeUserId?: string;
  readonly activeUserRole?: InviteRole;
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
  readonly host: HostInfo;
  readonly connection: Connection;
  readonly apiBase: string;
  readonly onRerunSetup: () => void;
  readonly onPreviewInvite: () => void;
}

export function WorkspaceSettingsView(props: WorkspaceSettingsViewProps) {
  const [tab, setTab] = useState<SettingsTab>(props.initialTab ?? "sandboxes");
  const [backdrop, setBackdrop] = useBackdropPreference();
  const { host } = props;
  const offline = props.connection !== "live";

  useEffect(() => {
    if (props.initialTab) {
      setTab(props.initialTab);
    }
  }, [props.initialTab]);

  return (
    <div className="mx-auto w-full max-w-[1080px] px-3 pt-6 pb-16 sm:px-8 sm:pt-8">
      <PageHeader
        title="Workspace settings"
        description="Sandboxes and models are shared across the org. Crews you own act as your connected accounts."
      />
      <div className="glass-sheet mt-5">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-y border-[var(--border)] py-2.5 text-[13px]">
          <span className="flex min-w-0 basis-full flex-wrap items-center gap-x-2 gap-y-1 text-[var(--ink-secondary)] sm:basis-auto sm:flex-1">
            <StatusDot tone={props.connection === "live" ? "live" : "idle"} />
            {props.connection === "live" ? (
              <>
                Connected to{" "}
                <code className="font-mono-code break-all text-[12px] text-[var(--ink)]">
                  {props.apiBase || location.origin}
                </code>
              </>
            ) : props.connection === "probing" ? (
              "Looking for the control plane…"
            ) : (
              <>
                Preview mode. Run{" "}
                <code className="font-mono-code text-[12px] text-[var(--ink)]">horizon start</code>{" "}
                to sync.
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

        <AppearanceRow backdrop={backdrop} onChange={setBackdrop} />

        <div className="mt-6 overflow-x-auto">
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
              modelStatus={host.modelStatus}
              api={props.api}
              offline={offline}
              onRefresh={host.refresh}
              onRecheck={host.recheck}
              onModelSaved={host.setOrgModel}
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
    </div>
  );
}

function AppearanceRow({
  backdrop,
  onChange,
}: {
  readonly backdrop: BackdropPreset;
  readonly onChange: (next: BackdropPreset) => void;
}) {
  return (
    <section
      aria-label="Appearance"
      className="flex flex-wrap items-center justify-between gap-4 border-b border-[var(--border)] py-3.5"
    >
      <div>
        <div className="text-[13px] font-medium text-[var(--ink)]">Appearance</div>
        <div className="text-[12px] text-[var(--muted)]">
          Watercolor canvas molded seamlessly behind the desktop workspace
        </div>
      </div>
      <fieldset
        aria-label="Canvas backdrop"
        className="flex flex-wrap items-center gap-2 border-0 p-0"
      >
        {BACKDROP_OPTIONS.map((opt) => {
          const active = backdrop === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              aria-pressed={active}
              onClick={() => onChange(opt.id)}
              className={`pressable inline-flex items-center gap-2 rounded-[9px] border p-1 pr-2.5 text-[12.5px] transition-[border-color,background-color] duration-150 ${
                active
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                  : "border-[var(--border)] bg-[var(--surface-panel-strong)] text-[var(--ink-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--ink)]"
              }`}
            >
              {opt.src ? (
                <img
                  src={opt.src}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="h-6 w-8 rounded-[5px] object-cover outline outline-1 -outline-offset-1 outline-black/10"
                />
              ) : (
                <span
                  aria-hidden="true"
                  className="h-6 w-8 rounded-[5px] bg-[var(--bg)] outline outline-1 -outline-offset-1 outline-black/10"
                />
              )}
              <span>{opt.label}</span>
              {active ? (
                <Check aria-hidden="true" className="h-3.5 w-3.5 text-[var(--accent-ink)]" />
              ) : null}
            </button>
          );
        })}
      </fieldset>
    </section>
  );
}
