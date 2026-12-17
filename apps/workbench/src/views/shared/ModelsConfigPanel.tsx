import { Wallet } from "lucide-react";
import { useEffect, useState } from "react";
import type { ControlPlane, Doctor, ModelProvider, OrgModelStatus } from "../../api/controlPlane";
import { CopyField } from "../../components/CopyField";
import { ProviderLogo } from "../../components/ProviderLogo";
import type { ModelRow } from "../onboarding/setupFlow";
import { CheckLine, useCheck } from "./CheckLine";
import { Band, Checking, INPUT, Panel, Ready, Row, RowButton } from "./Rows";

interface ModelsConfigPanelProps {
  readonly rows: readonly ModelRow[];
  readonly doctor: Doctor | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onRecheck: () => void;
  readonly onVerified: (provider: ModelProvider) => void;
  readonly onModelSaved?: ((orgModel: OrgModelStatus["orgModel"]) => void) | undefined;
  readonly initialMonthlyCapUsd?: number | undefined;
}

export function ModelsConfigPanel({
  rows,
  initialMonthlyCapUsd,
  onModelSaved,
  ...rest
}: ModelsConfigPanelProps) {
  const [cap, setCap] = useState(initialMonthlyCapUsd ?? 500);
  useEffect(() => {
    if (initialMonthlyCapUsd !== undefined) {
      setCap(initialMonthlyCapUsd);
    }
  }, [initialMonthlyCapUsd]);

  function saveCap(nextCap: number) {
    if (!rest.offline && Number.isFinite(nextCap) && nextCap >= 0) {
      void rest.api.setModelConfig({ monthlyCapUsd: nextCap }).then((res) => {
        if (res.ok) {
          onModelSaved?.(res.data.orgModel);
        }
      });
    }
  }

  return (
    <>
      <Band title="Providers">
        {rows.map((row) => (
          <ModelRowView key={row.id} row={row} {...rest} />
        ))}
      </Band>
      <Band title="Budget">
        <Row
          icon={<Wallet className="h-4 w-4" />}
          name="Monthly org spend cap"
          trailing={
            <label className="tabular-nums flex items-center gap-1 text-[13px] text-[var(--ink)]">
              $
              <input
                aria-label="Monthly org spend cap in dollars"
                inputMode="decimal"
                value={cap}
                onChange={(e) => setCap(Number(e.target.value) || 0)}
                onBlur={() => saveCap(cap)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    saveCap(cap);
                  }
                }}
                className={`${INPUT} w-20 text-right`}
              />
              <span className="text-[var(--muted)]">/ month</span>
            </label>
          }
        />
      </Band>
    </>
  );
}

function ModelRowView({
  row,
  doctor,
  api,
  offline,
  onRecheck,
  onVerified,
}: Omit<ModelsConfigPanelProps, "rows"> & { readonly row: ModelRow }) {
  const [open, setOpen] = useState(false);
  const [apiKey, setApiKey] = useState("");
  const [check, runCheck] = useCheck(offline);
  const cli = doctor?.clis.find((c) => c.id === row.id);

  const action =
    row.state === "ready" ? (
      <Ready />
    ) : row.state === "checking" ? (
      <Checking />
    ) : row.id === "ollama" ? (
      <RowButton onClick={onRecheck}>Check again</RowButton>
    ) : (
      <RowButton aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {row.state === "signed_out" ? "Sign in" : "Add key"}
      </RowButton>
    );

  return (
    <div>
      <Row
        icon={<ProviderLogo id={row.id} />}
        name={row.name}
        detail={row.detail}
        trailing={action}
      />
      {open && row.state !== "ready" ? (
        <Panel>
          {row.state === "signed_out" && cli ? (
            <div className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <CopyField value={cli.loginCommand} label="sign-in command" />
              </div>
              <RowButton onClick={onRecheck}>Check again</RowButton>
            </div>
          ) : null}
          <form
            className="flex items-center gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              runCheck(async () => {
                const result = await api.testModelProvider({
                  provider: row.id,
                  mode: "api_key",
                  apiKey,
                });
                if (result.ok && result.data.healthy) {
                  onVerified(row.id);
                }
                return result;
              });
            }}
          >
            <input
              type="password"
              autoComplete="off"
              aria-label={`${row.name} API key`}
              placeholder={row.state === "signed_out" ? "Or paste an API key" : "API key"}
              value={apiKey}
              onChange={(e) => setApiKey(e.target.value)}
              className={`${INPUT} flex-1`}
            />
            <RowButton type="submit" disabled={!apiKey.trim() || check.kind === "running"}>
              Test
            </RowButton>
          </form>
          <CheckLine check={check} />
        </Panel>
      ) : null}
    </div>
  );
}
