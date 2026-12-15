import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { HorizonWorkbenchState } from "@horizon/core";
import { BrowserWindow, Menu, Tray, app, ipcMain, nativeImage, shell } from "electron";
import type { DaemonStatus, MenuBarSummary } from "./bridge";
import { CHANNELS } from "./channels";
import { isSafeExternalUrl } from "./external-url";
import { menuBarSummary, trayTitle } from "./summary";

const PORT = 4310;
const API = `http://127.0.0.1:${PORT}`;
const REPO = join(__dirname, "../../..");
const CLI = join(REPO, "packages/cli/dist/cli.js");
const UI_FILE = join(REPO, "apps/workbench/dist/index.html");

let daemon: ChildProcess | null = null;
let startedAt = 0;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;

async function api<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${API}${path}`, { signal: AbortSignal.timeout(1000) });
    return res.ok ? ((await res.json()) as T) : null;
  } catch {
    return null;
  }
}

async function daemonStatus(): Promise<DaemonStatus> {
  const up = (await api<{ status: string }>("/api/health")) !== null;
  return {
    state: up ? "running" : daemon ? "starting" : "stopped",
    controlPlaneUrl: API,
    launchAgent: "none",
    uptimeSeconds: up && daemon ? Math.round((Date.now() - startedAt) / 1000) : 0,
  };
}

function terminateStaleDaemon(dataDir: string): void {
  const pidPath = join(dataDir, "daemon.pid");
  if (!existsSync(pidPath)) {
    return;
  }
  try {
    const pid = Number(readFileSync(pidPath, "utf8").trim());
    if (Number.isInteger(pid) && pid > 1 && pid !== process.pid) {
      try {
        process.kill(pid, "SIGTERM");
        setTimeout(() => {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Already exited.
          }
        }, 500).unref();
      } catch {
        // Process already gone.
      }
    }
  } catch {
    // Ignore corrupt pid file.
  } finally {
    try {
      rmSync(pidPath, { force: true });
    } catch {
      // Ignore cleanup errors.
    }
  }
}

async function startDaemon(): Promise<DaemonStatus> {
  if (!daemon && (await daemonStatus()).state === "stopped") {
    const dataDir = join(app.getPath("userData"), "control-plane");
    mkdirSync(dataDir, { recursive: true });
    terminateStaleDaemon(dataDir);
    daemon = spawn(
      process.execPath,
      [CLI, "start", "--port", String(PORT), "--data-dir", dataDir],
      {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (daemon.pid) {
      writeFileSync(join(dataDir, "daemon.pid"), String(daemon.pid), "utf8");
    }
    daemon.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(`[horizon-daemon] ${chunk.toString("utf8")}`);
    });
    startedAt = Date.now();
    daemon.once("exit", () => {
      daemon = null;
      try {
        rmSync(join(dataDir, "daemon.pid"), { force: true });
      } catch {
        // Ignore cleanup errors.
      }
    });
    for (let i = 0; i < 30 && (await daemonStatus()).state !== "running"; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  return daemonStatus();
}

async function stopDaemon(): Promise<DaemonStatus> {
  daemon?.kill("SIGTERM");
  daemon = null;
  await new Promise((r) => setTimeout(r, 300));
  return daemonStatus();
}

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
  void (devUrl ? win.loadURL(devUrl) : win.loadURL(API).catch(() => win?.loadFile(UI_FILE)));
}

async function refreshTray() {
  const s = await summary();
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
  const killDaemon = () => {
    const child = daemon;
    daemon = null;
    if (!child) {
      return;
    }
    child.kill("SIGTERM");
    setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
    }, 1_500).unref();
  };
  app.on("before-quit", killDaemon);
  process.once("SIGINT", () => {
    killDaemon();
    app.quit();
  });
  process.once("SIGTERM", () => {
    killDaemon();
    app.quit();
  });
  app.on("window-all-closed", () => {});

  void app.whenReady().then(async () => {
    ipcMain.handle(CHANNELS.getDaemonStatus, daemonStatus);
    ipcMain.handle(CHANNELS.startDaemon, startDaemon);
    ipcMain.handle(CHANNELS.stopDaemon, stopDaemon);
    ipcMain.handle(CHANNELS.getMenuBarSummary, summary);
    ipcMain.handle(CHANNELS.openExternalUrl, (_event, url: string) => {
      if (typeof url === "string" && isSafeExternalUrl(url)) {
        return shell.openExternal(url);
      }
    });

    await startDaemon();
    tray = new Tray(nativeImage.createEmpty());
    await refreshTray();
    setInterval(() => void refreshTray(), 15_000);
    showWindow();
  });
}
