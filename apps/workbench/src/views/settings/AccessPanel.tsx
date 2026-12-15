import type { Crew, OrgMember } from "@horizon/core";
import { useEffect, useState } from "react";
import type { ControlPlane, Doctor } from "../../api/controlPlane";
import { InviteRow, OrgAccessRows } from "../shared/AccessRows";
import { ConnectorsAndMcpPanel } from "../shared/ConnectorsAndMcpPanel";
import { Band } from "../shared/Rows";
import { WebhooksBand } from "./WebhooksBand";

const POLICY_COPY: Record<Crew["access"]["personalToSharedPolicy"], string> = {
  deny: "Deny",
  "redact-and-confirm": "Redact and confirm",
  "allow-classified": "Allow classified",
};

export function AccessPanel({
  crews,
  members,
  activeUserId,
  api,
  offline,
  doctor,
  team,
  orgUrl,
}: {
  readonly crews: readonly Crew[];
  readonly members: readonly OrgMember[];
  readonly activeUserId?: string;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly doctor?: Doctor | null;
  readonly team: string;
  readonly orgUrl: string;
}) {
  const activeMember = members.find((m) => m.id === activeUserId) ?? members[0];
  const [effectiveUrl, setEffectiveUrl] = useState(orgUrl);
  useEffect(() => {
    setEffectiveUrl(orgUrl);
  }, [orgUrl]);

  return (
    <div className="space-y-12">
      <div className="border-t border-[var(--border)]">
        <ConnectorsAndMcpPanel
          api={api}
          offline={offline}
          doctor={doctor}
          controlPlaneUrl={effectiveUrl}
          activeUserId={activeMember?.id}
          activeUserName={activeMember?.name}
        />
        <Band title="Reach this host">
          <OrgAccessRows
            orgUrl={effectiveUrl}
            api={api}
            offline={offline}
            onOrgUrlChange={setEffectiveUrl}
          />
        </Band>
        <WebhooksBand api={api} offline={offline} orgUrl={effectiveUrl} />
        <Band title="Team">
          <InviteRow api={api} offline={offline} team={team} orgUrl={effectiveUrl} />
        </Band>
      </div>
      <section aria-labelledby="connectors-heading">
        <h2 id="connectors-heading" className="text-[15px] font-semibold">
          Connector access by crew
        </h2>
        <p className="mt-0.5 text-[13px] text-[var(--muted)]">
          Service accounts run shared work. Personal connectors only exist inside their owner's
          sub-session, and promotion to shared context follows each crew's policy.
        </p>
        {crews.length === 0 ? (
          <p className="mt-4 border-y border-[var(--border)] py-3 text-[13px] text-[var(--muted)]">
            No crews yet. Each crew's service accounts and personal connectors show up here.
          </p>
        ) : (
          <div className="mt-4 overflow-x-auto">
            <table className="w-full min-w-[760px] text-left text-[13px]">
              <thead>
                <tr className="text-[12px] text-[var(--muted)]">
                  <th className="pb-2 font-normal">Crew</th>
                  <th className="pb-2 font-normal">Service accounts</th>
                  <th className="pb-2 font-normal">Personal connectors</th>
                  <th className="pb-2 font-normal">Personal to shared</th>
                </tr>
              </thead>
              <tbody>
                {crews.map((crew) => (
                  <tr key={crew.id} className="border-t border-[var(--border)] align-top">
                    <td className="py-3 pr-6">
                      <div className="font-medium text-[var(--ink)]">{crew.name}</div>
                      <div className="tabular-nums text-[12px] text-[var(--muted)]">
                        {crew.access.activeUsers}{" "}
                        {crew.access.activeUsers === 1 ? "person" : "people"} ·{" "}
                        {crew.access.surfaces.join(", ")}
                      </div>
                    </td>
                    <td className="py-3 pr-6 text-[var(--ink-secondary)]">
                      {crew.access.serviceConnectors.join(", ") || "None"}
                    </td>
                    <td className="py-3 pr-6 text-[var(--ink-secondary)]">
                      {crew.access.personalConnectors.length > 0
                        ? crew.access.personalConnectors.join(", ")
                        : "None"}
                    </td>
                    <td className="py-3 whitespace-nowrap text-[var(--ink)]">
                      {POLICY_COPY[crew.access.personalToSharedPolicy]}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <section aria-labelledby="members-heading">
        <h2 id="members-heading" className="text-[15px] font-semibold">
          People and sub-sessions
        </h2>
        <ul className="mt-4">
          {members.map((member) => (
            <li
              key={member.id}
              className="flex items-start gap-3 border-t border-[var(--border)] py-3 last:border-b"
            >
              <div className="min-w-0 flex-1 text-[13px]">
                <div className="text-[var(--ink)]">
                  <span className="font-medium">{member.name}</span>
                  <span className="text-[var(--muted)]"> · {member.role}</span>
                </div>
                <div className="mt-0.5 text-[12.5px] text-[var(--muted)]">
                  {member.subSessionPolicy}
                </div>
              </div>
              <div className="shrink-0 text-right text-[12.5px] text-[var(--ink-secondary)]">
                {member.personalConnectors.length > 0
                  ? member.personalConnectors.join(", ")
                  : "No personal connectors"}
              </div>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
