import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

export class ProgramRejected extends Error {}

const exec = promisify(execFile);
const runner = `import json, sys
request = json.load(sys.stdin)
scope = {}
exec(request["code"], scope)
json.dump(scope["solve"](request["input"]), sys.stdout, allow_nan=False)`;

// Ignore user CLI contexts, credentials and proxy settings. No remote engine or host fallback.
function docker(...args: string[]) {
  return exec("docker", ["--host=unix:///var/run/docker.sock", "--config=/var/empty", ...args], {
    env: { PATH: process.env.PATH },
    timeout: 5000,
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024,
    encoding: "buffer",
  });
}

async function remove(name: string) {
  // --rm normally wins. Verify absence even if the attached CLI was killed mid-output.
  await docker("rm", "-f", name).catch(() => {});
  for (const wait of [0, 100, 300]) {
    if (wait) await delay(wait);
    const remaining = await docker("ps", "-aq", "--filter", `name=^/${name}$`).catch(() => null);
    if (!remaining) break;
    if (!remaining.stdout.length) return;
  }
  throw new Error("Program cleanup unconfirmed.");
}

function finite(_key: string, value: unknown) {
  if (typeof value === "number" && !Number.isFinite(value)) throw new Error("Non-finite number.");
  return value;
}

/** Only pass inputs. An operator must trust the pinned Python image. Treat all output as untrusted. */
export async function runIsolatedProgram(
  image: string,
  code: string,
  input: unknown,
): Promise<unknown> {
  if (!/^sha256:[0-9a-f]{64}$/.test(image)) throw new Error("Expected a pinned Docker image ID.");
  if (Buffer.byteLength(code) > 16 * 1024) throw new Error("Program is too large.");
  const payload = JSON.stringify({ code, input }, finite);
  if (Buffer.byteLength(payload) > 256 * 1024) throw new Error("Program input is too large.");

  const format = '{{.Id}} {{json (index .Config "Volumes")}}';
  const local = await docker("image", "inspect", "--format", format, image).catch(() => null);
  if (local?.stdout.toString().trim() !== `${image} null`) {
    throw new Error("Expected a cached local Docker image with no volumes.");
  }

  const name = `horizon-program-${randomUUID()}`;
  try {
    // The interactive driver mounts a workspace and proxy. Pure evaluations get neither.
    // PID 1 enforces a wall deadline even if the attaching host process dies.
    const created = await docker(
      "create",
      "--pull=never",
      "--name",
      name,
      "--rm",
      "-i",
      "--network=none",
      "--ipc=none",
      "--read-only",
      "--no-healthcheck",
      "--log-driver=none",
      "--user=65534:65534",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--cpus=0.5",
      "--memory=128m",
      "--memory-swap=128m",
      "--pids-limit=2",
      "--ulimit=nofile=32:32",
      "--ulimit=core=0:0",
      "--ulimit=fsize=0:0",
      "--entrypoint=/usr/bin/env",
      image,
      "-i",
      "PATH=/usr/local/bin:/usr/bin:/bin",
      "/usr/bin/timeout",
      "--foreground",
      "--signal=KILL",
      "2s",
      "python3",
      "-ISB",
      "-c",
      runner,
    );
    if (created.stderr.length) throw new Error("Docker could not enforce all limits.");
    const task = docker("start", "-ai", name);
    task.child.stdin?.on("error", () => task.child.kill("SIGKILL")).end(payload);
    const { stdout, stderr } = await task;
    if (stderr.length) throw new Error("Unexpected program diagnostics.");
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(stdout), finite);
  } catch {
    // Never echo arbitrary stdout, stderr, input or code into a receipt.
    throw new ProgramRejected("Isolated program failed or exceeded its limits.");
  } finally {
    await remove(name);
  }
}
