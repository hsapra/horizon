import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, it } from "vitest";
import { runIsolatedProgram } from "./isolated-program.js";

const image = process.env.HORIZON_TEST_PROGRAM_IMAGE ?? "";

it("refuses tags, oversized payloads and invalid numbers before invoking Docker", async () => {
  const pin = `sha256:${"0".repeat(64)}`;
  await expect(runIsolatedProgram("python:3.12-slim", "", null)).rejects.toThrow("pinned");
  await expect(runIsolatedProgram(pin, "x".repeat(16_385), null)).rejects.toThrow("too large");
  await expect(runIsolatedProgram(pin, "", "x".repeat(262_144))).rejects.toThrow("too large");
  await expect(runIsolatedProgram(pin, "", [Number.NaN])).rejects.toThrow("Non-finite");
});

it.runIf(image)(
  "runs Python against input alone and removes the isolated job on success or failure",
  async () => {
    const containers = async () =>
      (
        await promisify(execFile)("docker", [
          "--host=unix:///var/run/docker.sock",
          "ps",
          "-aq",
          "--filter",
          "name=^/horizon-program-",
        ])
      ).stdout;
    const before = await containers();
    const probe = `import os, resource
def solve(data):
    status = dict(line.split(":", 1) for line in open("/proc/self/status"))
    return {
        "batch": [n * 2 for n in data],
        "uid": os.getuid(), "gid": os.getgid(),
        "readonly": bool(os.statvfs("/").f_flag & os.ST_RDONLY),
        "env": sorted(set(os.environ) - {"PATH", "LC_CTYPE"}),
        "caps": int(status["CapEff"], 16),
        "nnp": int(status["NoNewPrivs"]),
        "seccomp": int(status["Seccomp"]),
        "routes": len(open("/proc/net/route").readlines()[1:]),
        "mounted": any(os.path.exists(p) for p in [
            "/workspace", "/horizon-sdk", "/var/run/docker.sock", "/run/horizon/proxy.sock"
        ]),
        "fds": resource.getrlimit(resource.RLIMIT_NOFILE),
        "memory": int(open("/sys/fs/cgroup/memory.max").read()),
        "pids": int(open("/sys/fs/cgroup/pids.max").read()),
        "cpu": open("/sys/fs/cgroup/cpu.max").read().strip()
    }`;
    expect(await runIsolatedProgram(image, probe, [2, 3])).toEqual({
      batch: [4, 6],
      uid: 65534,
      gid: 65534,
      readonly: true,
      env: [],
      caps: 0,
      nnp: 1,
      seccomp: 2,
      routes: 0,
      mounted: false,
      fds: [32, 32],
      memory: 134217728,
      pids: 2,
      cpu: "50000 100000",
    });
    expect(await containers()).toBe(before);

    for (const statement of [
      'raise RuntimeError("private diagnostic")',
      'print("noise"); return data',
      'print("1e999",flush=True); raise SystemExit(0)',
      'return "x" * 1000000',
      'import sys; sys.stderr.write("x" * 1000000); return 1',
      "import time; time.sleep(30)",
    ]) {
      await expect(
        runIsolatedProgram(image, `def solve(data): ${statement}`, null),
      ).rejects.toThrow(/^Isolated program failed or exceeded its limits\.$/);
      expect(await containers()).toBe(before);
    }
  },
  30_000,
);
