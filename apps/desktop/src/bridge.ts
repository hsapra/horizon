export type DaemonState = "running" | "stopped" | "starting" | "failed";

export interface DaemonStatus {
  readonly state: DaemonState;
  readonly controlPlaneUrl: string;
  readonly launchAgent: "launchd" | "systemd" | "none";
  readonly uptimeSeconds: number;
}

export interface MenuBarSummary {
  readonly activeCrews: number;
  readonly runningTasks: number;
  readonly needsYou: number;
  readonly spentTodayUsd: number;
}

/**
 * Everything the native desktop shell exposes to the Workbench. The shell injects one
 * object as `window.__HORIZON_DESKTOP__`; in a plain browser it is absent and the
 * Workbench talks to the control plane over HTTP/SSE instead.
 */
export interface DesktopBridge {
  getDaemonStatus(): Promise<DaemonStatus>;
  startDaemon(): Promise<DaemonStatus>;
  stopDaemon(): Promise<DaemonStatus>;
  openExternalUrl(url: string): Promise<void>;
  getMenuBarSummary(): Promise<MenuBarSummary>;
  getSessionToken(): Promise<string | null>;
}

declare global {
  interface Window {
    __HORIZON_DESKTOP__?: DesktopBridge;
  }
}

export function getDesktopBridge(): DesktopBridge | null {
  return typeof window === "undefined" ? null : (window.__HORIZON_DESKTOP__ ?? null);
}
