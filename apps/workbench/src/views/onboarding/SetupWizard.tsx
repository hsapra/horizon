import type { SandboxPool } from "@horizon/core";
import { Check } from "lucide-react";
import { useState } from "react";
import type { AuthenticatedSession, ControlPlane, Org } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { HorizonLogo } from "../../components/HorizonLogo";
import { NewGoal } from "../home/NewGoal";
import { InviteRow, OrgAccessRows } from "../shared/AccessRows";
import { ConnectorsAndMcpPanel } from "../shared/ConnectorsAndMcpPanel";
import { ModelsConfigPanel } from "../shared/ModelsConfigPanel";
import { Band } from "../shared/Rows";
import type { HostInfo } from "../shared/useHostInfo";
import { OrgStep } from "./OrgStep";
import { SandboxStep } from "./SandboxStep";
import {
  type Connection,
  type OrgDraft,
  SETUP_STEPS,
  type SetupStep,
  canAdvance,
} from "./setupFlow";

const TITLES: Record<SetupStep, readonly [string, string]> = {
  org: ["Create your organization", "Name it and list your teams."],
  sandbox: ["Configure sandbox pools", "Choose a local, cloud or remote sandbox."],
  models: [
    "Connect models",
    "Measured goals currently require a signed-in Claude CLI on this host.",
  ],
  access: [
    "Connect your accounts and invite your team",
    "Connect personal or company accounts. Everything here is optional.",
  ],
  crew: ["Set your first goal", "Review the proposal in your workspace."],
};

interface SetupWizardProps {
  readonly api: ControlPlane;
  readonly host: HostInfo;
  readonly connection: Connection;
  readonly controlPlaneUrl: string;
  readonly session: AuthenticatedSession | null;
  readonly organization: Org;
  readonly onCreateOrg: (org: OrgDraft) => Promise<string | null>;
  readonly onPoolAdded: (pool: SandboxPool) => void;
  readonly onExit: () => void;
}

export function SetupWizard(props: SetupWizardProps) {
  const { api, connection, host } = props;
  const [index, setIndex] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const exists = props.organization.initialized;
  const [org, setOrg] = useState<OrgDraft>({
    orgName: exists ? props.organization.orgName : "",
    adminName: props.organization.adminName ?? "",
    teams: props.organization.teams,
  });
  const [orgUrl, setOrgUrl] = useState(props.controlPlaneUrl);
  const live = connection === "live";
  const step = SETUP_STEPS[index]?.id ?? "org";
  const [title, subtitle] = TITLES[step];

  async function next() {
    if (step === "org" && !exists) {
      setBusy(true);
      const failure = await props.onCreateOrg(org);
      setError(failure);
      setBusy(false);
      if (failure) return;
    }
    setIndex(index + 1);
  }

  return (
    <div className="min-h-screen bg-[var(--bg)]">
      <header className="flex h-12 items-center justify-between border-b border-[var(--border)] px-6">
        <span className="inline-flex items-center gap-2 text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
          <HorizonLogo size={22} />
          <span>{org.orgName.trim() || "Horizon"}</span>
        </span>
        {exists && (
          <button
            type="button"
            onClick={props.onExit}
            className="text-[13px] text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)]"
          >
            Skip to workspace
          </button>
        )}
      </header>
      <div className="mx-auto w-full max-w-[680px] px-6 pt-10">
        <ol aria-label="Setup steps" className="grid grid-cols-5 gap-3">
          {SETUP_STEPS.map((s, i) => (
            <li
              key={s.id}
              aria-current={i === index ? "step" : undefined}
              className={`tabular-nums flex items-start gap-1.5 border-t-2 pt-2 text-[12.5px] ${
                i === index
                  ? "border-[var(--accent)] font-medium text-[var(--ink)]"
                  : i < index
                    ? "border-[var(--ink-secondary)] text-[var(--ink-secondary)]"
                    : "border-[var(--border)] text-[var(--muted)]"
              }`}
            >
              {i < index ? (
                <Check aria-hidden="true" className="mt-0.5 h-3.5 w-3.5 shrink-0" />
              ) : (
                <span>{i + 1}</span>
              )}
              {s.label}
            </li>
          ))}
        </ol>
        <div className="mt-9 flex items-center gap-3.5">
          <HorizonLogo size={44} variant="tile" />
          <div className="min-w-0">
            <h1 className="text-[22px] font-semibold tracking-[-0.02em] text-[var(--ink)]">
              {title}
            </h1>
            <p className="mt-0.5 text-[13.5px] text-[var(--muted)]">{subtitle}</p>
          </div>
        </div>
      </div>

      {step === "crew" ? (
        <NewGoal
          api={api}
          ownerId={props.session?.userId}
          orgTeams={org.teams}
          onCreated={props.onExit}
          onCancel={() => setIndex(index - 1)}
        />
      ) : (
        <div className="mx-auto w-full max-w-[680px] px-6 pt-8 pb-16">
          {error && (
            <p role="alert" className="text-[var(--danger)]">
              {error}
            </p>
          )}
          {step === "org" ? <OrgStep org={org} onChange={setOrg} exists={exists} /> : null}
          {step === "sandbox" ? (
            <SandboxStep
              doctor={host.doctor}
              connection={connection}
              providers={host.providers}
              api={api}
              controlPlaneUrl={props.controlPlaneUrl}
              onPoolAdded={props.onPoolAdded}
            />
          ) : null}
          {step === "models" ? (
            <div className="border-t border-[var(--border)]">
              <ModelsConfigPanel
                rows={host.rows}
                doctor={host.doctor}
                api={api}
                offline={!live}
                initialMonthlyCapUsd={host.modelStatus?.orgModel.monthlyCapUsd}
                onRecheck={host.recheck}
                onModelSaved={host.setOrgModel}
                onVerified={host.verify}
              />
            </div>
          ) : null}
          {step === "access" ? (
            <div className="space-y-8">
              <ConnectorsAndMcpPanel
                api={api}
                offline={!live}
                doctor={host.doctor}
                activeUserId={props.session?.userId}
                activeUserRole={props.session?.role ?? "member"}
              />
              <div className="border-t border-[var(--border)]">
                <Band title="Reach this host">
                  <OrgAccessRows
                    orgUrl={orgUrl}
                    api={api}
                    offline={!live}
                    onOrgUrlChange={setOrgUrl}
                  />
                </Band>
                <Band title="Team">
                  <InviteRow
                    api={api}
                    offline={!live}
                    team={org.teams[0] ?? "general"}
                    teams={org.teams}
                    orgUrl={orgUrl}
                    onTeamAdded={(nextTeams) => setOrg((o) => ({ ...o, teams: nextTeams }))}
                  />
                </Band>
              </div>
            </div>
          ) : null}
          <div className="mt-10 flex items-center justify-between border-t border-[var(--border)] pt-5">
            <Button variant="ghost" disabled={index === 0} onClick={() => setIndex(index - 1)}>
              Back
            </Button>
            <Button
              variant="primary"
              disabled={busy || !canAdvance(step, org, connection, exists)}
              onClick={() => void next()}
            >
              Continue
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}
