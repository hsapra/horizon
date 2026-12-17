import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { ServerResponse } from "node:http";
import { extname, join, resolve } from "node:path";
import type { HorizonWorkbenchState } from "@horizon/core";
import type { ConnectedMcpServer, OrgConnectorId } from "@horizon/proxy";
import type { OrgModelConfig } from "./llm-adapter.js";

export type { OrgConnectorId };

export interface PersistedOrgMeta {
  readonly initialized: boolean;
  readonly orgName: string;
  readonly teams: readonly string[];
  readonly adminName?: string;
}

export interface PersistedControlPlaneData {
  readonly org: PersistedOrgMeta;
  readonly state: HorizonWorkbenchState;
  readonly mcpServers?: Record<string, readonly ConnectedMcpServer[]>;
  readonly orgModel?: OrgModelConfig;
  readonly connectorAccounts?: Partial<Record<OrgConnectorId, string>>;
  readonly teamConnectorAccounts?: Record<string, Partial<Record<OrgConnectorId, string>>>;
  readonly personalConnectorAccounts?: Record<string, Partial<Record<OrgConnectorId, string>>>;
  /** Non-secret configuration per sandbox pool (image, gpu, region, baseUrl, appName, etc.). Secrets stay strictly in EncryptedHostVault. */
  readonly sandboxPoolConfigs?: Record<string, Record<string, string>>;
  readonly publicUrl?: string;
  readonly requireSignedWebhooks?: boolean;
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export function loadPersistedData(dataDir: string): PersistedControlPlaneData | null {
  const filePath = join(dataDir, "workbench-state.json");
  if (!existsSync(filePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as PersistedControlPlaneData;
    if (parsed && typeof parsed === "object" && parsed.state && parsed.org) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function savePersistedData(dataDir: string, data: PersistedControlPlaneData): void {
  mkdirSync(dataDir, { recursive: true });
  const filePath = join(dataDir, "workbench-state.json");
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, JSON.stringify(data, null, 2), "utf8");
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failure when disk is full.
    }
    throw err;
  }
}

/**
 * Serves the built Workbench SPA bundle with path-traversal protection so
 * `horizon start` delivers both API and UI from one single port.
 */
export function serveStaticAsset(
  staticDir: string,
  pathname: string,
  res: ServerResponse,
): boolean {
  const root = resolve(staticDir);
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(root, rel);

  // Strict path traversal guard
  if (candidate !== root && !candidate.startsWith(`${root}/`)) {
    res.writeHead(403);
    res.end("Forbidden");
    return true;
  }

  let target = candidate;
  if (!existsSync(target) || statSync(target).isDirectory()) {
    target = join(root, "index.html");
    if (!existsSync(target)) {
      return false;
    }
  }

  const realRoot = realpathSync(root);
  const realTarget = realpathSync(target);
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}/`)) {
    res.writeHead(403);
    res.end("Forbidden");
    return true;
  }

  const ext = extname(realTarget).toLowerCase();
  const content = readFileSync(realTarget);
  res.writeHead(200, {
    "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
    "content-length": content.byteLength,
  });
  res.end(content);
  return true;
}
