import type { AccountActionType, RefiningCorrectionInput, RefiningScenario } from "@horizon/core";
import { Check } from "lucide-react";
import { useState } from "react";
import { Button } from "../../components/Button";

const ACTION_COPY: Record<AccountActionType, string> = {
  in_product_notification: "Post a status update",
  offer_discount: "Propose a policy exception",
  direct_customer_outreach: "Ask for missing details",
  escalate_csm: "Escalate to the owner",
};

interface GuardrailTestsProps {
  readonly scenarios: readonly RefiningScenario[];
  readonly onSave: (input: RefiningCorrectionInput) => void;
}

export function GuardrailTests({ scenarios, onSave }: GuardrailTestsProps) {
  return (
    <ul className="divide-y divide-[var(--border)]">
      {scenarios.slice(0, 3).map((s) => (
        <Example key={`${s.id}-${s.status}`} scenario={s} onSave={onSave} />
      ))}
    </ul>
  );
}

function Example({
  scenario,
  onSave,
}: {
  readonly scenario: RefiningScenario;
  readonly onSave: (input: RefiningCorrectionInput) => void;
}) {
  const [action, setAction] = useState<AccountActionType>(scenario.proposedActionType);
  const [copy, setCopy] = useState(scenario.proposedExecution);
  const changed = action !== scenario.proposedActionType || copy !== scenario.proposedExecution;
  const done = scenario.status !== "needs_review";

  return (
    <li className="py-4">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-[13px] font-medium text-[var(--ink)]">{scenario.title}</div>
          <div className="text-[12px] text-[var(--muted)]">{scenario.customerContext}</div>
        </div>
        {done ? (
          <span className="inline-flex shrink-0 items-center gap-1 text-[12px] text-[var(--ink-secondary)]">
            <Check aria-hidden="true" className="h-3.5 w-3.5" />
            {scenario.status === "verified" ? "Looks right" : "Changed"}
          </span>
        ) : null}
      </div>
      <label className="mt-3 flex items-center gap-2 text-[12.5px] text-[var(--muted)]">
        It would
        <select
          value={action}
          onChange={(e) => setAction(e.target.value as AccountActionType)}
          className="h-7 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-1.5 text-[12.5px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
        >
          {(Object.keys(ACTION_COPY) as AccountActionType[]).map((a) => (
            <option key={a} value={a}>
              {ACTION_COPY[a]}
            </option>
          ))}
        </select>
      </label>
      <label className="mt-2 block">
        <span className="sr-only">Wording for {scenario.title}</span>
        <textarea
          value={copy}
          onChange={(e) => setCopy(e.target.value)}
          rows={2}
          className="w-full resize-y border-l-2 border-[var(--border)] bg-transparent py-1 pl-3 text-[13px] leading-[1.5] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
        />
      </label>
      <div className="mt-2 flex justify-end gap-2">
        {changed ? (
          <Button
            variant="primary"
            className="h-7 px-2.5 text-[12.5px]"
            onClick={() =>
              onSave({
                scenarioId: scenario.id,
                actionType: action,
                executionCopy: copy,
                correctionNote: "Changed while testing guardrails",
              })
            }
          >
            Save change
          </Button>
        ) : !done ? (
          <Button
            className="h-7 px-2.5 text-[12.5px]"
            onClick={() =>
              onSave({
                scenarioId: scenario.id,
                actionType: action,
                executionCopy: copy,
                correctionNote: "Confirmed while testing guardrails",
              })
            }
          >
            Looks right
          </Button>
        ) : null}
      </div>
    </li>
  );
}
