import { X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { API_BASE, type ControlPlane } from "../../api/controlPlane";

export function AgentDesktopDialog({
  api,
  crewId,
  agentId,
  agentName,
  onClose,
}: {
  readonly api: ControlPlane;
  readonly crewId: string;
  readonly agentId: string;
  readonly agentName: string;
  readonly onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const screen = useRef<HTMLDivElement>(null);
  const [status, setStatus] = useState("Connecting…");
  useEffect(() => {
    dialog.current?.showModal();
    let cancelled = false;
    let disconnect: (() => void) | undefined;
    async function connect() {
      const { default: RFB } = await import("@novnc/novnc");
      if (cancelled) return;
      const result = await api.openDesktop(crewId, agentId);
      if (cancelled || !screen.current) return;
      if (!result.ok) {
        setStatus(result.message ?? "Desktop access requires a connected administrator.");
        return;
      }
      const url = new URL(`${API_BASE}/api/desktop`, window.location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const viewer = new RFB(screen.current, url.href, { wsProtocols: [result.data.ticket] });
      disconnect = () => viewer.disconnect();
      viewer.viewOnly = true;
      viewer.scaleViewport = true;
      viewer.addEventListener("connect", () => {
        if (!cancelled) setStatus("View only");
      });
      viewer.addEventListener("disconnect", () => {
        if (!cancelled) setStatus("Disconnected. Reopen to reconnect.");
      });
    }
    void connect().catch(() => {
      if (!cancelled) setStatus("Could not connect to this desktop.");
    });
    return () => {
      cancelled = true;
      disconnect?.();
    };
  }, [api, crewId, agentId]);

  return (
    <dialog
      ref={dialog}
      onCancel={onClose}
      aria-label={`${agentName} desktop`}
      className="m-auto flex h-[88vh] w-[94vw] max-w-[1500px] flex-col overflow-hidden rounded-xl border border-neutral-700 bg-neutral-950 p-0 text-white shadow-2xl backdrop:bg-black/60"
    >
      <div className="flex items-center justify-between gap-4 px-4 py-2 text-sm">
        <strong className="truncate">{agentName} · Desktop</strong>
        <output className="text-xs text-neutral-300">{status}</output>
        <button
          type="button"
          aria-label="Close desktop"
          onClick={onClose}
          className="rounded p-1 hover:bg-neutral-700"
        >
          <X size={17} />
        </button>
      </div>
      <div className="min-h-0 flex-1" ref={screen} />
    </dialog>
  );
}
