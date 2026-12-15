import type { SandboxPool } from "@horizon/core";
import { useState } from "react";
import type { ControlPlane, SandboxProviderManifest } from "../../api/controlPlane";
import { CopyField } from "../../components/CopyField";
import { ProviderLogo } from "../../components/ProviderLogo";
import { missingConfigFields } from "../onboarding/setupFlow";
import { CheckLine, useCheck } from "./CheckLine";
import { ConfigFields } from "./ConfigFields";
import { Band, Panel, Ready, Row, RowButton } from "./Rows";

interface SandboxPickerPanelProps {
  readonly title: string;
  readonly providers: readonly SandboxProviderManifest[];
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly controlPlaneUrl: string;
  readonly onPoolAdded: (pool: SandboxPool) => void;
}

export function SandboxPickerPanel({ title, providers, ...rest }: SandboxPickerPanelProps) {
  return (
    <Band title={title}>
      {providers
        .filter((p) => p.id !== "local-container")
        .map((p) => (
          <SandboxRow key={p.id} provider={p} {...rest} />
        ))}
    </Band>
  );
}

function SandboxRow({
  provider,
  api,
  offline,
  controlPlaneUrl,
  onPoolAdded,
}: Omit<SandboxPickerPanelProps, "providers" | "title"> & {
  readonly provider: SandboxProviderManifest;
}) {
  const [open, setOpen] = useState(false);
  const [poolName, setPoolName] = useState(provider.displayName);
  const [config, setConfig] = useState<Record<string, string>>({});
  const [pairing, setPairing] = useState<string | null>(null);
  const [added, setAdded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [check, runCheck] = useCheck(offline);
  const remote = provider.id === "remote-runner";
  const incomplete = missingConfigFields(provider, config).length > 0;

  function toggle() {
    setOpen((v) => !v);
    if (remote && !open && !offline) {
      void api.createRunnerPairing(controlPlaneUrl).then((r) => r.ok && setPairing(r.data.command));
    }
  }

  async function add() {
    setError(null);
    const result = await api.addSandboxPool({
      providerId: provider.id,
      name: poolName.trim() || provider.displayName,
      config,
    });
    if (result.ok) {
      setAdded(true);
      onPoolAdded(result.data.pool);
    } else {
      setError(result.message ?? "Couldn't add this pool. Check the settings and try again.");
    }
  }

  return (
    <div>
      <Row
        icon={<ProviderLogo id={provider.logoId} />}
        name={provider.displayName}
        detail={added ? "Added" : provider.description}
        trailing={
          added ? (
            <Ready />
          ) : (
            <RowButton aria-expanded={open} onClick={toggle}>
              Set up
            </RowButton>
          )
        }
      />
      {open && !added ? (
        <Panel>
          {remote ? (
            pairing ? (
              <>
                <p className="text-[12.5px] text-[var(--muted)]">
                  Run this on the remote machine. It dials out, so no ports open.
                </p>
                <CopyField value={pairing} label="pairing command" />
              </>
            ) : (
              <p className="text-[12.5px] text-[var(--muted)]">
                {offline
                  ? "Start the control plane to get a pairing command."
                  : "Creating a pairing command…"}
              </p>
            )
          ) : (
            <div className="space-y-2.5">
              <div>
                <label
                  htmlFor={`pool-name-${provider.id}`}
                  className="block text-[12px] text-[var(--muted)]"
                >
                  Pool name
                </label>
                <input
                  id={`pool-name-${provider.id}`}
                  type="text"
                  value={poolName}
                  onChange={(e) => setPoolName(e.target.value)}
                  placeholder={provider.displayName}
                  className="mt-1 h-8 w-full max-w-[420px] rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
              </div>
              <ConfigFields fields={provider.configFields} values={config} onChange={setConfig} />
            </div>
          )}
          <div className="flex items-center gap-2">
            {remote ? null : (
              <RowButton
                disabled={incomplete || check.kind === "running"}
                onClick={() => runCheck(() => api.testSandboxProvider(provider.id, config))}
              >
                Test connection
              </RowButton>
            )}
            <RowButton disabled={offline || incomplete} onClick={() => void add()}>
              Add pool
            </RowButton>
            <CheckLine check={check} />
          </div>
          {error ? <p className="text-[12.5px] text-[var(--danger)]">{error}</p> : null}
        </Panel>
      ) : null}
    </div>
  );
}
