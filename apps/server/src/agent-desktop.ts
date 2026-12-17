import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { Duplex } from "node:stream";
import { promisify } from "node:util";
import { EntityMailbox } from "@horizon/runtime";
import {
  BROWSER_HARNESS_MJS,
  type SandboxBrowserRequest,
  type SandboxBrowserResult,
  boundOutput,
  resolveStorageStatePath,
  safeWorkspacePath,
} from "@horizon/sandbox";
import { crewSlug } from "./daemon-helpers.js";
import type { SandboxExecInput, SandboxExecOutput } from "./sandbox-manager.js";

const run = promisify(execFile);
const docker = (args: string[], timeout = 12000) =>
  run("docker", args, { timeout, maxBuffer: 2 * 1024 * 1024 });
const key = (...parts: string[]) =>
  createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 24);

function cwd(path = ".") {
  const dir = resolve("/workspace", path);
  if (dir !== "/workspace" && !dir.startsWith("/workspace/"))
    throw new Error("Desktop path leaves the shared workspace");
  return dir;
}

export type AgentDesktops = ReturnType<typeof createAgentDesktops>;

// The installation owns the containers. Each agent owns one home volume.
// Only the verified crew workspace crosses the container boundary.
export function createAgentDesktops(dataDir: string, image = "horizon-agent-desktop:local") {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9.\/:@_-]*$/.test(image)) throw new Error("Invalid desktop image");
  mkdirSync(dataDir, { recursive: true });
  const root = realpathSync(dataDir);
  const identity = join(root, "sandbox-namespace");
  if (!existsSync(identity)) writeFileSync(identity, randomUUID(), { flag: "wx", mode: 0o600 });
  const namespace = readFileSync(identity, "utf8").trim();
  if (!namespace) throw new Error("Empty sandbox namespace");
  const owner = `io.horizon.desktop=${key(namespace, root)}`;
  const crewLabel = (crewId: string) => `io.horizon.crew=${key(namespace, crewId)}`;
  const locks = new EntityMailbox();
  const pending = new Set<Promise<unknown>>();
  const browsers = new EntityMailbox();

  async function ensure(crewId: string, agentId: string) {
    const name = `horizon-desk-${key(namespace, root, crewId, agentId)}`;
    const start = locks.enqueue(name, async () => {
      const dir = safeWorkspacePath(root, join("crews", crewSlug(crewId)));
      mkdirSync(dir, { recursive: true });
      if (realpathSync(dir) !== dir || dir.includes(","))
        throw new Error("Unsafe desktop workspace");
      const args = [
        "--rm",
        "--init",
        "--name",
        name,
        "--hostname",
        name,
        "--label",
        owner,
        "--label",
        crewLabel(crewId),
        "--user=1000:1000",
        "--network=none",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--memory=1536m",
        "--cpus=1",
        "--pids-limit=192",
        "--shm-size=256m",
        "--tmpfs=/tmp:rw,noexec,nosuid,nodev,size=256m",
        "--mount",
        `type=bind,src=${dir},dst=/workspace`,
        "--tmpfs=/workspace/.sandbox-env:rw,noexec,nosuid,nodev,size=64m,mode=1777",
        "--mount",
        `type=volume,src=${name},dst=/home/node`,
        image,
      ];
      const label = `io.horizon.launch=${key(...args)}`;
      const { stdout } = await docker([
        "ps",
        "--filter",
        `label=${label}`,
        "--format",
        "{{.Names}}",
      ]);
      if (stdout.trim() !== name) {
        await docker(["run", "--pull=never", "-d", "--label", label, ...args], 25000);
        try {
          await docker(["exec", name, "timeout", "15", "horizon-desktop", "ready"], 18000);
        } catch (err) {
          await docker(["rm", "-f", name]).catch(() => {});
          throw err;
        }
      }
      return { name };
    });
    pending.add(start);
    try {
      return await start;
    } finally {
      pending.delete(start);
    }
  }

  return {
    ensure,
    async connect(crewId: string, agentId: string): Promise<Duplex> {
      const { name } = await ensure(crewId, agentId);
      const child = spawn("docker", ["exec", "-i", name, "socat", "STDIO", "TCP:127.0.0.1:5900"], {
        stdio: ["pipe", "pipe", "ignore"],
      });
      const stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
      child.once("error", (err) => stream.destroy(err));
      child.once("exit", () => stream.destroy());
      // Duplex.from emits AbortError when a viewer closes without a half-close.
      stream.once("error", () => child.kill());
      stream.once("close", () => child.kill());
      return stream;
    },
    async exec(
      crewId: string,
      agentId: string,
      input: SandboxExecInput,
    ): Promise<SandboxExecOutput> {
      const { name } = await ensure(crewId, agentId);
      const started = Date.now();
      const seconds = Math.min(180, Math.max(5, input.timeoutSec ?? 60));
      const limit = Math.min(512000, Math.max(1000, input.maxStdoutChars ?? 8000));
      const job = docker(
        [
          "exec",
          "-i",
          "-w",
          cwd(input.cwd),
          name,
          "timeout",
          "-k",
          "2",
          String(seconds),
          "horizon-desktop",
          "exec",
        ],
        (seconds + 5) * 1000,
      );
      job.child.stdin?.on("error", () => {}).end(input.command);
      const result = await job.then(
        (out) => ({ ...out, exitCode: 0, timedOut: false }),
        (err: NodeJS.ErrnoException & { stdout?: string; stderr?: string; killed?: boolean }) => {
          if (typeof err.code !== "number" && !err.killed) throw err;
          return {
            exitCode: Number(err.code ?? 124),
            stdout: err.stdout ?? "",
            stderr: err.stderr ?? "",
            timedOut: Boolean(err.killed) || Number(err.code) === 124,
          };
        },
      );
      return {
        ...result,
        stdout: boundOutput(result.stdout, limit),
        stderr: boundOutput(result.stderr, 4000),
        durationMs: Date.now() - started,
        isolation: "container",
      };
    },
    async browser(
      crewId: string,
      agentId: string,
      req: SandboxBrowserRequest,
    ): Promise<SandboxBrowserResult> {
      const { name } = await ensure(crewId, agentId);
      return browsers.enqueue(name, async () => {
        const dir = join(root, "crews", crewSlug(crewId));
        const state = req.storageStateName
          ? resolveStorageStatePath(dir, req.storageStateName).relPath
          : undefined;
        const file = (req.screenshotName ?? `screen-${Date.now()}`)
          .replace(/[^a-zA-Z0-9._-]+/g, "-")
          .replace(/\.png$/i, "");
        const screenshot = file ? `.artifacts/screenshots/${name}-${file}.png` : undefined;
        const workdir = cwd(req.cwd);
        const job = docker(
          ["exec", "-i", name, "node", "--input-type=module", "-e", BROWSER_HARNESS_MJS],
          Math.min(180000, Math.max(30000, (req.waitMs ?? 10000) + 25000)),
        );
        job.child.stdin
          ?.on("error", () => {})
          .end(
            JSON.stringify({
              ...req,
              desktop: true,
              workspace: "/workspace",
              cwd: workdir,
              nodeModulePaths: ["/opt/horizon/node_modules/playwright-core"],
              storageStatePath: state ? join("/home/node", state) : undefined,
              storageStateRelPath: state,
              screenshotPath: screenshot ? join("/workspace", screenshot) : undefined,
              screenshotRelPath: screenshot,
            }),
          );
        const { stdout } = await job;
        return JSON.parse(stdout.trim().split("\n").at(-1) ?? "") as SandboxBrowserResult;
      });
    },
    async stop(crewId?: string) {
      await Promise.allSettled([...pending]);
      const { stdout } = await docker([
        "ps",
        "-q",
        "--filter",
        `label=${owner}`,
        ...(crewId ? ["--filter", `label=${crewLabel(crewId)}`] : []),
      ]);
      const ids = stdout.trim().split(/\s+/).filter(Boolean);
      if (ids.length) await docker(["stop", "-t", "5", ...ids], 20000);
    },
  };
}
