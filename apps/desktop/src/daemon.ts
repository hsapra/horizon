import type { ChildProcess } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import type { DaemonState, DaemonStatus } from "./bridge";

// Only a refused loopback connection is evidence that it is safe to launch.
// A busy server can time out while checkpointing, especially after sleep.
async function probe(url: string): Promise<DaemonState> {
  try {
    const response = await fetch(`${url}/api/health`, {
      signal: AbortSignal.timeout(1_500),
      redirect: "error",
    });
    if (!response.ok) return "failed";
    const body = await response.json();
    return body?.status === "ok" &&
      Number.isInteger(body.crews) &&
      Number.isInteger(body.openInbox) &&
      Number.isInteger(body.busSeq)
      ? "running"
      : "failed";
  } catch (err) {
    const cause = err instanceof Error ? err.cause : undefined;
    return cause && typeof cause === "object" && "code" in cause && cause.code === "ECONNREFUSED"
      ? "stopped"
      : "failed";
  }
}

export function createDaemonSupervisor(
  controlPlaneUrl: string,
  launch: () => ChildProcess,
  log: (message: string) => void,
) {
  let wanted = false;
  let child: ChildProcess | undefined;
  let startedAt = 0;
  let launching: Promise<DaemonStatus> | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let failures = 0;

  async function status(): Promise<DaemonStatus> {
    const state = await probe(controlPlaneUrl);
    return {
      state: state === "stopped" && child ? "starting" : state,
      controlPlaneUrl,
      launchAgent: "none",
      uptimeSeconds: state === "running" && child ? Math.round((Date.now() - startedAt) / 1000) : 0,
    };
  }

  function scheduleRetry() {
    if (!wanted || retry) return;
    // A persistent error should back off, not leave the desktop offline forever.
    const delay = Math.min(60_000, 2_000 * 2 ** Math.min(failures++, 5));
    log(`Retrying Horizon in ${delay}ms`);
    retry = setTimeout(() => {
      retry = undefined;
      void reconcile();
    }, delay);
  }

  async function ensureRunning(): Promise<DaemonStatus> {
    const current = await status();
    if (current.state !== "stopped" || !wanted || child || retry) return current;
    let launched: ChildProcess;
    try {
      launched = launch();
    } catch {
      log("Unable to spawn Horizon");
      scheduleRetry();
      return { ...current, state: "failed" };
    }
    child = launched;
    startedAt = Date.now();
    const exited = () => {
      if (child !== launched) return;
      child = undefined;
      if (Date.now() - startedAt > 5 * 60_000) failures = 0;
      scheduleRetry();
    };
    launched.once("exit", (code, signal) => {
      log(`Horizon exited (code=${code}, signal=${signal})`);
      exited();
    });
    launched.on("error", (err) => {
      log(`Horizon process error: ${err.message}`);
      if (!launched.pid) exited();
    });
    // Coalesce startup, IPC and resume requests while the server binds.
    const deadline = startedAt + 8_000;
    while (wanted && child === launched && Date.now() < deadline) {
      const checking = await status();
      if (checking.state === "running") return checking;
      await wait(250);
    }
    return status();
  }

  function reconcile(): Promise<DaemonStatus> {
    launching ??= ensureRunning().finally(() => {
      launching = undefined;
    });
    return launching;
  }

  function start(): Promise<DaemonStatus> {
    wanted = true;
    return reconcile();
  }

  async function stop(): Promise<DaemonStatus> {
    wanted = false;
    if (retry) clearTimeout(retry);
    retry = undefined;
    failures = 0;
    // Never signal a process identified only by a port or a PID from disk.
    const owned = child;
    if (owned && !owned.killed) owned.kill("SIGTERM");
    const deadline = Date.now() + 2_500;
    while (owned && child === owned && Date.now() < deadline) await wait(50);
    return status();
  }

  return { status, start, reconcile, stop };
}
