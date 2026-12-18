import { contextBridge, ipcRenderer } from "electron";
import type { DesktopBridge } from "./bridge";
import { CHANNELS } from "./channels";

const bridge: DesktopBridge = {
  getDaemonStatus: () => ipcRenderer.invoke(CHANNELS.getDaemonStatus),
  startDaemon: () => ipcRenderer.invoke(CHANNELS.startDaemon),
  stopDaemon: () => ipcRenderer.invoke(CHANNELS.stopDaemon),
  openExternalUrl: (url) => ipcRenderer.invoke(CHANNELS.openExternalUrl, url),
  getMenuBarSummary: () => ipcRenderer.invoke(CHANNELS.getMenuBarSummary),
  getSessionToken: () => ipcRenderer.invoke(CHANNELS.getSessionToken),
};

contextBridge.exposeInMainWorld("__HORIZON_DESKTOP__", bridge);
