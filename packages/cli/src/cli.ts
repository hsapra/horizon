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
    const portIdx = rest.indexOf("--port");
    const port = portIdx >= 0 ? Number(rest[portIdx + 1]) : 4310;
    const dirIdx = rest.indexOf("--data-dir");
    const dataDir =
      (dirIdx >= 0 && rest[dirIdx + 1] ? rest[dirIdx + 1] : join(homedir(), ".horizon")) ??
      join(homedir(), ".horizon");
    const requireAuth = rest.includes("--require-auth");

    const cliDir = dirname(fileURLToPath(import.meta.url));
    const candidateStatic = resolve(cliDir, "../../../apps/workbench/dist");
    const staticDir = existsSync(join(candidateStatic, "index.html")) ? candidateStatic : undefined;

    const tickIdx = rest.indexOf("--tick-ms");
    const tickMs = tickIdx >= 0 ? Number(rest[tickIdx + 1]) : 120_000;
    const daemonTickIntervalMs = Number.isFinite(tickMs) && tickMs >= 1_000 ? tickMs : 120_000;

    const cp = createHorizonControlPlane({
      dataDir,
      requireAuth,
      autoStartDaemon: true,
      daemonTickIntervalMs,
      allowLiveCli: true,
      ...(staticDir ? { staticDir } : {}),
    });
    const url = await cp.listen(Number.isFinite(port) ? port : 4310);
    process.stdout.write(`Horizon listening at ${url} (data: ${dataDir})\n`);
    process.stdout.write(
      `Always-on CrewDaemon + background Meta-Loops active (${Math.round(daemonTickIntervalMs / 1000)}s cadence)\n`,
    );
    if (staticDir) {
      process.stdout.write(`Workbench UI served at ${url}\n`);
    }
    if (requireAuth) {
      process.stdout.write(`Admin Bearer token: ${cp.adminToken}\n`);
    }

    const shutdown = async () => {
      const timer = setTimeout(() => process.exit(0), 2_000);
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
