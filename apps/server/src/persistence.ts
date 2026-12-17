import {
  existsSync,
  lstatSync,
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
  readonly mcpServers?: readonly ConnectedMcpServer[];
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

// Only an absent file means first startup. Permissions, broken links and invalid
// contents must never cause the control plane to initialize over existing data.
export function readOptionalFile(filePath: string): string | undefined {
  if (!lstatSync(filePath, { throwIfNoEntry: false })) return undefined;
  return readFileSync(filePath, "utf8");
}

export function loadPersistedData(dataDir: string): PersistedControlPlaneData | null {
  const raw = readOptionalFile(join(dataDir, "workbench-state.json"));
  if (raw === undefined) return null;
  let parsed: PersistedControlPlaneData;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Invalid JSON in workbench-state.json. Restore the file before restarting.");
  }
  const org = parsed?.org;
  const state = parsed?.state;
  if (
    typeof org?.initialized !== "boolean" ||
    typeof org.orgName !== "string" ||
    !Array.isArray(org.teams) ||
    !org.teams.every((team) => typeof team === "string") ||
    typeof state?.orgName !== "string" ||
    typeof state.hostAppliance?.tailscaleUrl !== "string" ||
    typeof state.defaultSandboxPoolId !== "string" ||
    ![
      state.crews,
      state.orgMembers,
      state.sandboxPools,
      state.threads,
      state.inbox,
      state.artifacts,
      state.metaProposals,
      state.decisionLedger,
      state.proceduralMemory,
      state.workingNow,
      state.upcoming,
      state.modelRoutes,
      state.refiningScenarios,
      state.bootstrappingSources,
      state.knownUnknowns,
      state.busEvents,
      state.boundaryAudits,
      state.iorEntities,
    ].every(Array.isArray) ||
    (state.replayCases !== undefined && !Array.isArray(state.replayCases)) ||
    (state.sessions !== undefined && !Array.isArray(state.sessions)) ||
    (parsed.mcpServers !== undefined && !Array.isArray(parsed.mcpServers))
  ) {
    throw new Error(
      "Invalid workspace in workbench-state.json. Restore the file before restarting.",
    );
  }
  return parsed;
}

export function savePersistedData(dataDir: string, data: PersistedControlPlaneData): void {
  mkdirSync(dataDir, { recursive: true });
  writeAtomicFile(join(dataDir, "workbench-state.json"), JSON.stringify(data, null, 2));
}

export function writeAtomicFile(filePath: string, contents: string): void {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  try {
    writeFileSync(tmpPath, contents, { mode: 0o600, flag: "wx" });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") rmSync(tmpPath, { force: true });
    } catch {
      // Preserve the original write failure.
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
