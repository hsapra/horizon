import { type CrewAudience, type OrgMember, isPrivateCrew, memberTeams } from "@horizon/core";
import { useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { LiveSpinner } from "../../components/LiveSpinner";
import { CrewAccessPicker } from "./CrewAccessPicker";

export function NewGoal({
  api,
  ownerId,
  members = [],
  orgTeams = [],
  onCreated,
  onCancel,
}: {
  readonly api: ControlPlane;
  readonly ownerId?: string;
  readonly members?: readonly OrgMember[];
  readonly orgTeams?: readonly string[];
  readonly onCreated: () => void;
  readonly onCancel: () => void;
}) {
  const [objective, setObjective] = useState("");
  const [viewers, setViewers] = useState<CrewAudience | undefined>(undefined);
  const [editors, setEditors] = useState<CrewAudience | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const allTeams = [...new Set([...orgTeams, ...members.flatMap((m) => memberTeams(m))])];

  async function submit() {
    if (!objective.trim() || pending) return;
    setPending(true);
    setError("");
    const shared = !isPrivateCrew({
      ...(ownerId ? { owner: ownerId } : {}),
      ...(viewers ? { viewers } : {}),
      ...(editors ? { editors } : {}),
    });
    const result = await api.createGoal(
      objective.trim(),
      shared
        ? {
            ...(viewers ? { viewers } : {}),
            ...(editors ? { editors } : {}),
          }
        : undefined,
    );
    setPending(false);
    if (result.ok) onCreated();
    else
      setError(result.message ?? "Couldn’t create the goal. Check the connection and try again.");
  }

  return (
    <form
      className="mx-auto w-full max-w-[680px] space-y-4 px-6 py-8"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label htmlFor="objective" className="block text-[19px] font-semibold tracking-[-0.01em]">
        What should this crew improve?
      </label>
      <textarea
        id="objective"
        rows={5}
        maxLength={2000}
        required
        disabled={pending}
        className="glass-panel block w-full resize-y rounded-[10px] border border-[var(--border-strong)] p-4 text-[14px] leading-relaxed placeholder:text-[var(--muted)]"
        value={objective}
        onChange={(e) => setObjective(e.target.value)}
        placeholder="Describe the outcome, where to look and what must stay protected."
      />
      <div className="glass-panel rounded-[10px] border border-[var(--border-chrome)] p-4">
        <CrewAccessPicker
          viewers={viewers}
          editors={editors}
          members={members}
          teams={allTeams}
          disabled={pending}
          {...(ownerId ? { ownerId } : {})}
          onChange={(next) => {
            setViewers(next.viewers);
            setEditors(next.editors);
          }}
        />
      </div>
      <p className="text-[13px] text-[var(--muted)]">
        Review the baseline, target, guard and budget before work starts.
      </p>
      {error && (
        <p role="alert" className="text-[13px] text-[var(--danger)]">
          {error}
        </p>
      )}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onCancel} disabled={pending}>
          Back
        </Button>
        <Button variant="primary" type="submit" disabled={!objective.trim() || pending}>
          {pending ? (
            <>
              <LiveSpinner /> Checking evidence…
            </>
          ) : (
            "Propose measurement"
          )}
        </Button>
      </div>
    </form>
  );
}
