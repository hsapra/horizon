import { Check } from "lucide-react";
import { useState } from "react";
import type { ApiResult, CheckResult } from "../../api/controlPlane";
import { LiveSpinner } from "../../components/LiveSpinner";

export type CheckRun =
  | { readonly kind: "idle" }
  | { readonly kind: "running" }
  | { readonly kind: "ok" | "failed"; readonly detail: string };

function fromResult(result: ApiResult<CheckResult>): CheckRun {
  if (!result.ok) {
    const detail =
      result.error === "offline"
        ? "Start the control plane to run this test."
        : result.error === "not_found"
          ? "This control plane can't run this test yet."
          : "The test didn't finish. Try again.";
    return { kind: "failed", detail };
  }
  const extra = [
    result.data.account,
    result.data.latencyMs === undefined ? undefined : `${result.data.latencyMs} ms`,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    kind: result.data.healthy ? "ok" : "failed",
    detail: extra ? `${result.data.detail} · ${extra}` : result.data.detail,
  };
}

export function useCheck(
  offline: boolean,
): readonly [CheckRun, (run: () => Promise<ApiResult<CheckResult>>) => void] {
  const [check, setCheck] = useState<CheckRun>({ kind: "idle" });
  return [
    check,
    (run) => {
      if (offline) {
        setCheck(fromResult({ ok: false, error: "offline" }));
        return;
      }
      setCheck({ kind: "running" });
      void run().then((result) => setCheck(fromResult(result)));
    },
  ];
}

export function CheckLine({ check }: { readonly check: CheckRun }) {
  if (check.kind === "idle") {
    return null;
  }
  return (
    <p className="tabular-nums flex items-center gap-2 text-[12.5px] text-[var(--ink-secondary)]">
      {check.kind === "running" ? (
        <LiveSpinner />
      ) : check.kind === "ok" ? (
        <Check aria-label="Passed" className="h-3.5 w-3.5 text-[var(--ink)]" />
      ) : (
        <span
          aria-label="Failed"
          className="h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--danger)]"
        />
      )}
      {check.kind === "running" ? "Testing…" : check.detail}
    </p>
  );
}
