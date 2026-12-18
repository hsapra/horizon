#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { isBuiltin } from "node:module";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectLocalSandboxDriver } from "@horizon/sandbox";
import { goalUsage, runGoalCommand } from "./goals.js";

export interface DoctorReport {
  readonly nodeVersion: string;
  readonly nodeOk: boolean;
  readonly sandbox: { readonly kind: string; readonly binary: string } | null;
  readonly ollamaReachable: boolean;
}

export async function runDoctor(): Promise<DoctorReport> {
  const driver = await detectLocalSandboxDriver();
  let ollamaReachable = false;
  try {
    const res = await fetch("http://127.0.0.1:11434/api/tags", {
      signal: AbortSignal.timeout(500),
    });
    ollamaReachable = res.ok;
  } catch {
    ollamaReachable = false;
  }
  return {
    nodeVersion: process.versions.node,
    nodeOk: isBuiltin("node:sqlite"),
    sandbox: driver ? { kind: driver.kind, binary: driver.binary } : null,
    ollamaReachable,
  };
}

async function main(): Promise<void> {
  const [, , cmd, ...rest] = process.argv;

  if (cmd === "doctor") {
    const report = await runDoctor();
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    process.exitCode = report.nodeOk ? 0 : 1;
    return;
  }

  if (cmd === "start") {
    const { createHorizonControlPlane } = await import("@horizon/server");
    const readFlag = (name: string): string | undefined => {
      const idx = rest.indexOf(name);
      return idx >= 0 && rest[idx + 1] ? rest[idx + 1] : undefined;
    };
    const host = readFlag("--host") ?? process.env.HORIZON_HOST ?? "127.0.0.1";
    const port = Number(readFlag("--port") ?? process.env.HORIZON_PORT ?? "4310");
    const dataDir =
      readFlag("--data-dir") ?? process.env.HORIZON_DATA_DIR ?? join(homedir(), ".horizon");
    const publicUrl = readFlag("--public-url") ?? process.env.HORIZON_PUBLIC_URL;
    const rawOrigins = readFlag("--allowed-origins") ?? process.env.HORIZON_ALLOWED_ORIGINS;
    const allowedOrigins = rawOrigins
      ? rawOrigins
          .split(",")
          .map((o) => o.trim())
          .filter(Boolean)
      : undefined;

    const cliDir = dirname(fileURLToPath(import.meta.url));
    const candidateStatic = resolve(cliDir, "../../../apps/workbench/dist");
    const staticDir = existsSync(join(candidateStatic, "index.html")) ? candidateStatic : undefined;

    const tickMs = Number(readFlag("--tick-ms") ?? process.env.HORIZON_TICK_MS ?? "120000");
    const daemonTickIntervalMs = Number.isFinite(tickMs) && tickMs >= 1_000 ? tickMs : 120_000;

    const cp = createHorizonControlPlane({
      dataDir,
      autoStartDaemon: true,
      daemonTickIntervalMs,
      allowLiveCli: true,
      ...(publicUrl ? { publicUrl } : {}),
      ...(allowedOrigins && allowedOrigins.length > 0 ? { allowedOrigins } : {}),
      ...(staticDir ? { staticDir } : {}),
    });
    const url = await cp.listen(Number.isFinite(port) ? port : 4310, host);
    process.stdout.write(`Horizon listening at ${url} (bind: ${host}, data: ${dataDir})\n`);
    process.stdout.write(
      `Always-on CrewDaemon + background Meta-Loops + GitHub ETag poller active (${Math.round(daemonTickIntervalMs / 1000)}s cadence)\n`,
    );
    if (publicUrl) {
      process.stdout.write(`Public webhook base URL: ${publicUrl.replace(/\/$/, "")}\n`);
    }
    if (staticDir) {
      process.stdout.write(`Workbench UI served at ${url}\n`);
    }
    if (process.send) {
      process.send(cp.adminToken);
    } else if (process.stdout.isTTY && !process.env.HORIZON_ADMIN_TOKEN?.trim()) {
      process.stdout.write(
        `Admin sign-in link: ${url.replace(/\/$/, "")}/#signin=${encodeURIComponent(cp.adminToken)}\n`,
      );
    }

    const shutdown = async () => {
      // Let an accepted subscription turn settle before closing SQLite.
      const timer = setTimeout(() => process.exit(1), 150_000);
      timer.unref();
      try {
        await cp.close();
      } finally {
        process.exit(0);
      }
    };
    process.on("unhandledRejection", (reason) => {
      const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
      process.stderr.write(`[horizon-daemon] Unhandled rejection: ${detail}\n`);
    });
    process.on("uncaughtException", (err) => {
      process.stderr.write(`[horizon-daemon] Uncaught exception: ${err.stack || err.message}\n`);
    });
    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
    return;
  }

  if (cmd === "create" || cmd === "goals" || cmd === "goal") {
    try {
      const output = await runGoalCommand(cmd, rest);
      process.stdout.write(`${output}\n`);
    } catch (error) {
      process.stderr.write(`${error instanceof Error ? error.message : "Goal command failed"}\n`);
      process.exitCode = 1;
    }
    return;
  }

  process.stdout.write(`horizon doctor | start [--port 4310]\n${goalUsage}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  void main();
}
