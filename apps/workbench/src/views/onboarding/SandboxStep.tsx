import type { SandboxPool } from "@horizon/core";
import { getDesktopBridge } from "@horizon/desktop";
import { Cpu, Power, ShieldCheck, TriangleAlert } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { ControlPlane, Doctor, SandboxProviderManifest } from "../../api/controlPlane";
import { CopyField } from "../../components/CopyField";
import { ProviderLogo, ProviderMark } from "../../components/ProviderLogo";
import { Switch } from "../../components/Switch";
import { Band, Checking, Panel, Ready, Row } from "../shared/Rows";
import { SandboxPickerPanel } from "../shared/SandboxPickerPanel";
import { type Connection, hostChecks } from "./setupFlow";

const CHECK_ICON: Record<string, ReactNode> = {
  node: <Cpu className="h-4 w-4" />,
  sandbox: <ProviderMark id="local-container" />,
  proxy: <ShieldCheck className="h-4 w-4" />,
};

interface SandboxStepProps {
  readonly doctor: Doctor | null;
  readonly connection: Connection;
  readonly providers: readonly SandboxProviderManifest[];
  readonly api: ControlPlane;
  readonly controlPlaneUrl: string;
  readonly onPoolAdded: (pool: SandboxPool) => void;
}

export function SandboxStep({
  doctor,
  connection,
  providers,
  api,
  controlPlaneUrl,
  onPoolAdded,
}: SandboxStepProps) {
  const local = providers.find((p) => p.id === "local-container");
  return (
    <div className="border-t border-[var(--border)]">
      <Band title="Machine">
        {connection === "offline" ? (
          <>
            <Row
              icon={<TriangleAlert className="h-4 w-4" />}
              name="Control plane isn't running"
              detail="Start it to check this machine"
            />
            <Panel>
              <CopyField value="horizon start --port 4310" label="start command" />
            </Panel>
          </>
        ) : (
          hostChecks(doctor, connection).map((c) => (
            <Row
              key={c.id}
              icon={CHECK_ICON[c.id]}
              name={c.label}
              detail={c.state === "ok" ? null : c.detail}
              trailing={c.state === "running" ? <Checking /> : c.state === "ok" ? <Ready /> : null}
            />
          ))
        )}
        <DaemonRow />
      </Band>
      <Band title="Default">
        <Row
          icon={<ProviderLogo id="local-container" selected />}
          name={local?.displayName ?? "Local host container"}
          detail="$0 · runs on this machine"
          trailing={<Ready />}
        />
      </Band>
      <SandboxPickerPanel
        title="Add more"
        providers={providers}
        api={api}
        offline={connection !== "live"}
        controlPlaneUrl={controlPlaneUrl}
        onPoolAdded={onPoolAdded}
      />
    </div>
  );
}

function DaemonRow() {
  const desktop = getDesktopBridge();
  const [running, setRunning] = useState(false);
  useEffect(() => {
    void desktop?.getDaemonStatus().then((s) => setRunning(s.state === "running"));
  }, [desktop]);
  if (!desktop) {
    return null;
  }
  return (
    <Row
      icon={<Power className="h-4 w-4" />}
      name="Keep running in the menu bar"
      trailing={
        <Switch
          checked={running}
          label="Keep running in the menu bar"
          onChange={() =>
            void (running ? desktop.stopDaemon() : desktop.startDaemon()).then((s) =>
              setRunning(s.state === "running"),
            )
          }
        />
      }
    />
  );
}
