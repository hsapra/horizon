import { type ChildProcess, spawn } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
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
const ICON_FILE = join(REPO, "apps/desktop/assets/icon.png");

let daemon: ChildProcess | null = null;
let startedAt = 0;
let win: BrowserWindow | null = null;
let tray: Tray | null = null;
let daemonIntentionalStop = false;
let restartTimer: ReturnType<typeof setTimeout> | null = null;
let recentRestartTimestamps: number[] = [];
let adminToken: string | null = process.env.HORIZON_ADMIN_TOKEN?.trim() || null;
let resolveTokenWaiter: (() => void) | null = null;

const MAX_DAEMON_LOG_BYTES = 2 * 1024 * 1024;
const RESTART_BACKOFF_MS = [2_000, 5_000, 15_000, 30_000] as const;
const ADMIN_TOKEN_PATTERN = /^Admin Bearer token:\s*(\S+)\s*$/;

function isTrustedWorkbenchOrigin(url: string | undefined): boolean {
  if (!url) {
    return false;
  }
  if (url === API || url.startsWith(`${API}/`) || url.startsWith("file://")) {
    return true;
  }
  const devUrl = process.env.HORIZON_UI_URL?.trim().replace(/\/$/, "");
  return Boolean(devUrl && (url === devUrl || url.startsWith(`${devUrl}/`)));
}

function captureDaemonStdoutLine(dataDir: string, line: string): void {
  const match = ADMIN_TOKEN_PATTERN.exec(line.trim());
  if (match?.[1]) {
    adminToken = match[1];
    resolveTokenWaiter?.();
    resolveTokenWaiter = null;
    appendDaemonLog(dataDir, "Admin Bearer token: [redacted]\n");
    return;
  }
  appendDaemonLog(dataDir, `${line}\n`);
}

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
    const res = await fetch(`${API}${path}`, {
      ...(adminToken ? { headers: { authorization: `Bearer ${adminToken}` } } : {}),
      signal: AbortSignal.timeout(1000),
    });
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
  daemonIntentionalStop = false;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (!daemon && (await daemonStatus()).state === "stopped") {
    adminToken = process.env.HORIZON_ADMIN_TOKEN?.trim() || null;
    const dataDir = join(app.getPath("userData"), "control-plane");
    mkdirSync(dataDir, { recursive: true });
    terminateStaleDaemon(dataDir);
    appendDaemonLog(
      dataDir,
      `[${new Date().toISOString()}] Starting Horizon daemon on port ${PORT}\n`,
    );
    daemon = spawn(
      process.execPath,
      [CLI, "start", "--port", String(PORT), "--data-dir", dataDir],
      {
        env: {
          ...process.env,
          ELECTRON_RUN_AS_NODE: "1",
          GIT_TERMINAL_PROMPT: "0",
          GCM_INTERACTIVE: "never",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    if (daemon.pid) {
      writeFileSync(join(dataDir, "daemon.pid"), String(daemon.pid), "utf8");
    }
    let stdoutBuffer = "";
    daemon.stdout?.on("data", (chunk: Buffer) => {
      stdoutBuffer += chunk.toString("utf8");
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? "";
      for (const line of lines) {
        captureDaemonStdoutLine(dataDir, line);
      }
    });
    daemon.stdout?.once("end", () => {
      if (stdoutBuffer) {
        captureDaemonStdoutLine(dataDir, stdoutBuffer);
        stdoutBuffer = "";
      }
    });
    daemon.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      process.stderr.write(`[horizon-daemon] ${text}`);
      appendDaemonLog(dataDir, `[stderr] ${text}`);
    });
    startedAt = Date.now();
    daemon.once("exit", (code, signal) => {
      daemon = null;
      resolveTokenWaiter?.();
      resolveTokenWaiter = null;
      appendDaemonLog(
        dataDir,
        `[${new Date().toISOString()}] Horizon daemon exited (code=${String(code)}, signal=${String(signal)})\n`,
      );
      try {
        rmSync(join(dataDir, "daemon.pid"), { force: true });
      } catch {
        // Ignore cleanup errors.
      }
      if (!daemonIntentionalStop) {
        const now = Date.now();
        recentRestartTimestamps = recentRestartTimestamps.filter((ts) => now - ts < 5 * 60_000);
        if (recentRestartTimestamps.length < 5) {
          const delayMs =
            RESTART_BACKOFF_MS[
              Math.min(recentRestartTimestamps.length, RESTART_BACKOFF_MS.length - 1)
            ] ?? 15_000;
          recentRestartTimestamps.push(now);
          appendDaemonLog(
            dataDir,
            `[${new Date().toISOString()}] Auto-restarting Horizon daemon in ${delayMs}ms (attempt ${recentRestartTimestamps.length}/5)\n`,
          );
          restartTimer = setTimeout(() => {
            restartTimer = null;
            void startDaemon();
          }, delayMs);
        } else {
          appendDaemonLog(
            dataDir,
            `[${new Date().toISOString()}] Paused auto-restart after 5 crashes within 5m; check daemon.log\n`,
          );
        }
      }
    });
    for (let i = 0; i < 30 && (await daemonStatus()).state !== "running"; i++) {
      await new Promise((r) => setTimeout(r, 250));
    }
    if (daemon && !adminToken) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolveTokenWaiter = null;
          resolve();
        }, 500);
        resolveTokenWaiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
  }
  return daemonStatus();
}

async function stopDaemon(): Promise<DaemonStatus> {
  daemonIntentionalStop = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  daemon?.kill("SIGTERM");
  daemon = null;
  adminToken = null;
  resolveTokenWaiter?.();
  resolveTokenWaiter = null;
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
    daemonIntentionalStop = true;
    if (restartTimer) {
      clearTimeout(restartTimer);
      restartTimer = null;
    }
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
    if (process.platform === "darwin" && app.dock && existsSync(ICON_FILE)) {
      app.dock.setIcon(nativeImage.createFromPath(ICON_FILE));
    }
    ipcMain.handle(CHANNELS.getDaemonStatus, daemonStatus);
    ipcMain.handle(CHANNELS.startDaemon, startDaemon);
    ipcMain.handle(CHANNELS.stopDaemon, stopDaemon);
    ipcMain.handle(CHANNELS.getMenuBarSummary, summary);
    ipcMain.handle(CHANNELS.getSessionToken, (event) =>
      isTrustedWorkbenchOrigin(event.senderFrame?.url) ? adminToken : null,
    );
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
