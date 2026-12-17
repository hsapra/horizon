#!/usr/bin/env node
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { detectLocalSandboxDriver } from "@horizon/sandbox";
import { createHorizonControlPlane } from "@horizon/server";
import { runCreateCrew } from "./create-crew.js";
import { runEngineeringCrewDemo } from "./demo.js";

export interface DoctorReport {
  readonly nodeVersion: string;
  readonly nodeOk: boolean;
  readonly sandbox: { readonly kind: string; readonly binary: string } | null;
  readonly ollamaReachable: boolean;
}

export async function runDoctor(): Promise<DoctorReport> {
  const major = Number(process.versions.node.split(".")[0]);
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
    nodeOk: major >= 22,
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
    const readFlag = (name: string): string | undefined => {
      const idx = rest.indexOf(name);
      return idx >= 0 && rest[idx + 1] ? rest[idx + 1] : undefined;
    };
    const host = readFlag("--host") ?? process.env.HORIZON_HOST ?? "127.0.0.1";
    const port = Number(readFlag("--port") ?? process.env.HORIZON_PORT ?? "4310");
    const dataDir =
      readFlag("--data-dir") ?? process.env.HORIZON_DATA_DIR ?? join(homedir(), ".horizon");
    const requireAuth =
      rest.includes("--require-auth") ||
      process.env.HORIZON_REQUIRE_AUTH === "true" ||
      process.env.HORIZON_REQUIRE_AUTH === "1";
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
      requireAuth,
      autoStartDaemon: true,
      daemonTickIntervalMs,
      allowLiveCli: true,
      ...(process.env.HORIZON_AGENT_DESKTOP_IMAGE
        ? { agentDesktopImage: process.env.HORIZON_AGENT_DESKTOP_IMAGE }
        : {}),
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
    if (requireAuth && process.stdout.isTTY && !process.env.HORIZON_ADMIN_TOKEN) {
      process.stdout.write(`Admin Bearer token: ${cp.adminToken}\n`);
    }

    const shutdown = async () => {
      const timer = setTimeout(() => {
        process.stderr.write(
          "Timed out draining Horizon workers. Check pending operations before retrying.\n",
        );
        process.exit(1);
      }, 30_000);
      timer.unref();
      try {
        await cp.close();
        process.exit(0);
      } catch {
        process.stderr.write(
          "Horizon shutdown failed. Check pending operations before retrying.\n",
        );
        process.exit(1);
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

  if (cmd === "demo") {
    const useDocker = !rest.includes("--local");
    const goalIdx = rest.indexOf("--goal");
    const goal =
      (goalIdx >= 0 && rest[goalIdx + 1]) ||
      "Implement a token-bucket rate limiter in limiter.py with unit tests in test_limiter.py";
    const modelIdx = rest.indexOf("--model");
    const model = (modelIdx >= 0 && rest[modelIdx + 1]) || "haiku";
    await runEngineeringCrewDemo({ goal, useDocker, model });
    return;
  }

  if (cmd === "create") {
    const modelIdx = rest.indexOf("--model");
    const model = (modelIdx >= 0 && rest[modelIdx + 1]) || "haiku";
    const daysIdx = rest.indexOf("--days");
    const horizonDays = daysIdx >= 0 ? Number(rest[daysIdx + 1]) : 14;
    const briefParts: string[] = [];
    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i];
      if (!arg) {
        continue;
      }
      if (arg === "--model" || arg === "--days") {
        i += 1;
        continue;
      }
      briefParts.push(arg);
    }
    const brief = briefParts.join(" ").trim();
    if (!brief) {
      process.stderr.write(
        'Usage: horizon create "<natural-language crew brief>" [--days 14] [--model haiku]\n',
      );
      process.exitCode = 1;
      return;
    }
    await runCreateCrew({
      brief,
      model,
      horizonDays: Number.isFinite(horizonDays) && horizonDays > 0 ? horizonDays : 14,
    });
    return;
  }

  process.stdout.write(
    'Usage: horizon <doctor | start [--port 4310] | demo [--local] | create "<brief>" [--days 14] [--model haiku]>\n',
  );
}

if (import.meta.url === `file://${process.argv[1]}`) {
  void main();
}
