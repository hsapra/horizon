import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HorizonWorkbenchState } from "@horizon/core";
import {
  BrowserWindow,
  Menu,
  Tray,
  app,
  ipcMain,
  nativeImage,
  powerMonitor,
  shell,
} from "electron";
import type { MenuBarSummary } from "./bridge";
import { CHANNELS } from "./channels";
import { createDaemonSupervisor } from "./daemon";
import { isSafeExternalUrl } from "./external-url";
import { menuBarSummary, trayTitle } from "./summary";

const port = Number(process.env.HORIZON_PORT);
const PORT = Number.isInteger(port) && port > 0 && port <= 65_535 ? port : 4310;
const API = `http://127.0.0.1:${PORT}`;
const REPO = join(__dirname, "../../..");
const CLI = join(REPO, "packages/cli/dist/cli.js");
const UI_FILE = join(REPO, "apps/workbench/dist/index.html");
const ICON_FILE = join(REPO, "apps/desktop/assets/icon.png");

let win: BrowserWindow | null = null;
let tray: Tray | null = null;

const MAX_DAEMON_LOG_BYTES = 2 * 1024 * 1024;

function appendDaemonLog(dataDir: string, line: string): void {
  try {
    const logPath = join(dataDir, "daemon.log");
    if (existsSync(logPath) && statSync(logPath).size > MAX_DAEMON_LOG_BYTES) {
      writeFileSync(logPath, `[${new Date().toISOString()}] [rotated log]\n`, "utf8");
    }
    appendFileSync(logPath, line, "utf8");
  } catch {
    // Ignore logging errors (e.g. ENOSPC).
  }
}

async function api<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(1000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

function launchDaemon(): ChildProcess {
  const dataDir = join(app.getPath("userData"), "control-plane");
  mkdirSync(dataDir, { recursive: true });
  appendDaemonLog(dataDir, `[${new Date().toISOString()}] Starting Horizon on port ${PORT}\n`);
  const child = spawn(
    process.execPath,
    [CLI, "start", "--host", "127.0.0.1", "--port", String(PORT), "--data-dir", dataDir],
    {
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
        GIT_TERMINAL_PROMPT: "0",
        GCM_INTERACTIVE: "never",
      },
      // The CLI may print its admin token to stdout. Never copy it to daemon.log.
      stdio: ["ignore", "ignore", "pipe"],
    },
  );
  child.stderr?.on("data", (chunk: Buffer) => {
    appendDaemonLog(dataDir, `[stderr] ${chunk.toString("utf8")}`);
  });
  return child;
}

const daemon = createDaemonSupervisor(API, launchDaemon, (message) =>
  appendDaemonLog(
    join(app.getPath("userData"), "control-plane"),
    `[${new Date().toISOString()}] ${message}\n`,
  ),
);

async function summary(): Promise<MenuBarSummary | null> {
  const state = await api<HorizonWorkbenchState>("/api/state");
  return state ? menuBarSummary(state) : null;
}

function showWindow() {
  if (win) {
    win.show();
    win.focus();
    return;
  }
  win = new BrowserWindow({
    width: 1360,
    height: 860,
    minWidth: 1024,
    minHeight: 700,
    title: "Horizon",
    backgroundColor: "white",
    ...(existsSync(ICON_FILE) ? { icon: ICON_FILE } : {}),
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (isSafeExternalUrl(url)) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });
  win.on("closed", () => {
    win = null;
  });
  const devUrl = process.env.HORIZON_UI_URL;
  const window = win;
  if (devUrl) void window.loadURL(devUrl);
  else {
    void daemon.status().then(async ({ state }) => {
      if (window.isDestroyed()) return;
      if (state === "running") {
        try {
          await window.loadURL(API);
          return;
        } catch {
          // A restart during navigation will reconnect on the next tray refresh.
        }
      }
      if (!window.isDestroyed()) await window.loadFile(UI_FILE);
    });
  }
}

async function refreshTray() {
  const { state } = await daemon.reconcile();
  if (
    state === "running" &&
    win?.webContents.getURL().startsWith("file:") &&
    !process.env.HORIZON_UI_URL
  ) {
    void win.loadURL(API).catch(() => win?.loadFile(UI_FILE));
  }
  const s = state === "running" ? await summary() : null;
  tray?.setTitle(trayTitle(s));
  tray?.setContextMenu(
    Menu.buildFromTemplate([
      ...(s
        ? [
            {
              label: `${s.activeCrews} crews active · ${s.runningTasks} tasks running`,
              enabled: false,
            },
            {
              label: `${s.needsYou} need you · $${s.spentTodayUsd.toFixed(2)} spent today`,
              enabled: false,
            },
          ]
        : [{ label: "Control plane is not running", enabled: false }]),
      { type: "separator" as const },
      { label: "Open Horizon", click: showWindow },
      { label: "Quit", role: "quit" as const },
    ]),
  );
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  app.on("before-quit", () => {
    void daemon.stop();
  });
  process.once("SIGINT", () => app.quit());
  process.once("SIGTERM", () => app.quit());
  // Closing the last window leaves the tray and control plane available.
  app.on("window-all-closed", () => {});

  void app.whenReady().then(async () => {
    if (process.platform === "darwin" && app.dock && existsSync(ICON_FILE)) {
      app.dock.setIcon(nativeImage.createFromPath(ICON_FILE));
    }
    ipcMain.handle(CHANNELS.getDaemonStatus, daemon.status);
    ipcMain.handle(CHANNELS.startDaemon, daemon.start);
    ipcMain.handle(CHANNELS.stopDaemon, daemon.stop);
    ipcMain.handle(CHANNELS.getMenuBarSummary, summary);
    ipcMain.handle(CHANNELS.openExternalUrl, (_event, url: string) => {
      if (typeof url === "string" && isSafeExternalUrl(url)) {
        return shell.openExternal(url);
      }
    });

    tray = new Tray(
      process.platform === "darwin" || !existsSync(ICON_FILE)
        ? nativeImage.createEmpty()
        : nativeImage.createFromPath(ICON_FILE).resize({ width: 16, height: 16 }),
    );
    await daemon.start();
    await refreshTray();
    powerMonitor.on("resume", () => void refreshTray());
    setInterval(() => void refreshTray(), 15_000);
    showWindow();
  });
}
