import { useState } from "react";
import type { ControlPlane } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { LiveSpinner } from "../../components/LiveSpinner";

export function NewGoal({
  api,
  onCreated,
  onCancel,
}: {
  readonly api: ControlPlane;
  readonly onCreated: () => void;
  readonly onCancel: () => void;
}) {
  const [objective, setObjective] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  async function submit() {
    if (!objective.trim() || pending) return;
    setPending(true);
    setError("");
    const result = await api.createGoal(objective.trim());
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
