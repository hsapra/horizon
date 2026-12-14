import type { ModelRoute } from "@horizon/core";
import type { ControlPlane, Doctor, ModelProvider } from "../../api/controlPlane";
import type { ModelRow } from "../onboarding/setupFlow";
import { ModelsConfigPanel } from "../shared/ModelsConfigPanel";
import { Band, Row } from "../shared/Rows";

interface ModelsPanelProps {
  readonly routes: readonly ModelRoute[];
  readonly rows: readonly ModelRow[];
  readonly doctor: Doctor | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onRecheck: () => void;
  readonly onVerified: (provider: ModelProvider) => void;
}

export function ModelsPanel({ routes, ...rest }: ModelsPanelProps) {
  const total = routes.reduce((sum, r) => sum + r.monthlySpendUsd, 0);
  return (
    <div className="border-t border-[var(--border)]">
      <ModelsConfigPanel {...rest} />
      {routes.length > 0 ? (
        <Band title="This month">
          {routes.map((route) => (
            <Row
              key={route.id}
              icon={null}
              name={<span className="font-mono-code text-[12.5px]">{route.model}</span>}
              detail={route.status === "fallback" ? `Fallback · ${route.usage}` : route.usage}
              trailing={
                <span className="tabular-nums text-[13px] text-[var(--ink)]">
                  ${route.monthlySpendUsd.toLocaleString()}
                </span>
              }
            />
          ))}
          <Row
            icon={null}
            name={<span className="text-[var(--muted)]">Total</span>}
            trailing={
              <span className="tabular-nums text-[13px] font-medium text-[var(--ink)]">
                ${total.toLocaleString()}
              </span>
            }
          />
        </Band>
      ) : null}
    </div>
  );
}
