import type { ReactNode } from "react";
import { useState } from "react";
import { INPUT } from "../shared/Rows";
import { type OrgDraft, parseTeams, validateOrg } from "./setupFlow";

export function OrgStep({
  org,
  onChange,
  exists,
}: {
  readonly org: OrgDraft;
  readonly onChange: (org: OrgDraft) => void;
  readonly exists: boolean;
}) {
  const [teamsText, setTeamsText] = useState(org.teams.join(", "));
  const errors = Object.values(validateOrg(org));

  if (exists) {
    return (
      <p className="border-y border-[var(--border)] py-4 text-[13.5px] text-[var(--ink-secondary)]">
        <span className="font-medium text-[var(--ink)]">{org.orgName}</span> is already set up
        {org.adminName ? `, with ${org.adminName} as org admin` : ""}. Teams: {org.teams.join(", ")}
        .
      </p>
    );
  }

  return (
    <div className="space-y-4">
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
        <Field label="Organization name">
          <input
            value={org.orgName}
            placeholder="Acme Corp"
            onChange={(e) => onChange({ ...org, orgName: e.target.value })}
            className={`${INPUT} h-9 w-full`}
          />
        </Field>
        <Field label="Your name (first org admin)">
          <input
            value={org.adminName}
            placeholder="Ada Park"
            onChange={(e) => onChange({ ...org, adminName: e.target.value })}
            className={`${INPUT} h-9 w-full`}
          />
        </Field>
      </div>
      <Field label="Teams, separated by commas">
        <input
          value={teamsText}
          onChange={(e) => {
            setTeamsText(e.target.value);
            onChange({ ...org, teams: parseTeams(e.target.value) });
          }}
          className={`${INPUT} h-9 w-full`}
        />
      </Field>
      <label className="flex cursor-pointer items-center gap-2 text-[13px] text-[var(--ink-secondary)]">
        <input
          type="checkbox"
          checked={org.loadSamples}
          onChange={(e) => onChange({ ...org, loadSamples: e.target.checked })}
          className="h-3.5 w-3.5 accent-[var(--accent)]"
        />
        Load sample crews to explore
      </label>
      {errors.length > 0 && (org.orgName || org.adminName) ? (
        <p className="text-[12.5px] text-[var(--muted)]">{errors.join(" ")}</p>
      ) : null}
    </div>
  );
}

function Field({ label, children }: { readonly label: string; readonly children: ReactNode }) {
  return (
    // biome-ignore lint/a11y/noLabelWithoutControl: the control is passed as children
    <label className="block space-y-1">
      <span className="block text-[12.5px] text-[var(--muted)]">{label}</span>
      {children}
    </label>
  );
}
