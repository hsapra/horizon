import { type CrewAudience, type OrgMember, memberTeams } from "@horizon/core";
import { useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { LiveSpinner } from "../../components/LiveSpinner";
import { AccessModeToggle, CrewAccessList, hasSharedAudience } from "./CrewAccessPicker";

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
  const [mode, setMode] = useState<"private" | "shared">("private");
  const [viewers, setViewers] = useState<CrewAudience | undefined>(undefined);
  const [editors, setEditors] = useState<CrewAudience | undefined>(undefined);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  const allTeams = [...new Set([...orgTeams, ...members.flatMap((m) => memberTeams(m))])];
  const sharedReady = mode === "private" || hasSharedAudience(viewers, editors, ownerId);

  async function submit() {
    if (!objective.trim() || !sharedReady || pending) return;
    setPending(true);
    setError("");
    const result = await api.createGoal(
      objective.trim(),
      mode === "shared"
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
      <div className="glass-panel space-y-2.5 rounded-[10px] border border-[var(--border-chrome)] p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-[13px] font-medium text-[var(--ink)]">Access</span>
          <AccessModeToggle value={mode} disabled={pending} onChange={setMode} />
        </div>
        {mode === "private" ? (
          <p className="text-[12.5px] text-[var(--muted)]">Only you can see or steer this crew.</p>
        ) : (
          <div className="space-y-2">
            <CrewAccessList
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
            {!sharedReady && (
              <p className="text-[12px] text-[var(--muted)]">
                Add at least one person, team, or everyone, or switch back to Private.
              </p>
            )}
          </div>
        )}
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
        <Button
          variant="primary"
          type="submit"
          disabled={!objective.trim() || !sharedReady || pending}
        >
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
