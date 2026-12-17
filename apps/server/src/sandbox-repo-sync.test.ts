import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScopedWorkspaceDriver } from "@horizon/sandbox";
import { expect, it, onTestFinished, vi } from "vitest";
import { syncGitHubRepo } from "./sandbox-repo-sync.js";

const token = "fixture-only-secret";
const encoded = Buffer.from(`x-access-token:${token}`).toString("base64");
const input = { owner: "fixture", repo: "project" };
const url = "https://github.com/fixture/project.git";

// Only substitute the network transport. All Git operations, configuration
// lookup, shallow history and working tree updates run against a real fixture.
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "horizon-git-"));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    }).trim();
  const remote = join(root, "upstream");
  const workspace = join(root, "workspace");
  const local = join(workspace, "repos", input.repo);
  const binary = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  git(root, "init", "-q", "-b", "main", remote);
  for (const text of ["before", "after"]) {
    writeFileSync(join(remote, "file"), text);
    git(remote, "add", "file");
    git(
      remote,
      "-c",
      "user.name=test",
      "-c",
      "user.email=test@example.org",
      "-c",
      "commit.gpgSign=false",
      "commit",
      "-qm",
      text,
    );
  }
  const base = git(remote, "rev-parse", "HEAD~1");
  const log = join(root, "calls");
  writeFileSync(
    join(root, "git"),
    `#!/bin/sh
set -eu
printf '%s|%s\\n' "$PWD" "$*" >> "${log}"
export GIT_ALLOW_PROTOCOL=file
case "\${GIT_CONFIG_KEY_0:-}" in
  http.*)
    test "$GIT_CONFIG_VALUE_0" = "Authorization: Basic ${encoded}"
    printf 'auth cwd=%s\\n' "$PWD" >> "${log}"
    case "$*" in *missing*) echo "$GIT_CONFIG_VALUE_0 ${token}" >&2; exit 128 ;; esac
    exec "${binary}" -c "url.file://${remote}.insteadOf=${url}" "$@"
    ;;
esac
exec "${binary}" "$@"
`,
    { mode: 0o700 },
  );
  vi.stubEnv("PATH", `${root}:${process.env.PATH}`);
  return { workspace, local, base, log };
}

it(
  "contains auth on Git failure and fetches an absent base SHA into a shallow checkout",
  { timeout: 20_000 },
  async () => {
    const { workspace, local, base, log } = fixture();
    const result = await syncGitHubRepo(workspace, { ...input, branch: "missing" }, token);
    expect(result).toHaveProperty("error");
    expect(JSON.stringify(result)).not.toContain(encoded);
    expect(JSON.stringify(result)).not.toContain(token);
    expect(await syncGitHubRepo(workspace, input, token)).toMatchObject({
      ok: true,
      branch: "main",
    });
    expect(readFileSync(join(local, "file"), "utf8")).toBe("after");
    expect(await syncGitHubRepo(workspace, { ...input, branch: base }, token)).toMatchObject({
      ok: true,
      branch: "HEAD",
    });
    expect(readFileSync(join(local, "file"), "utf8")).toBe("before");
    const cfg = join(local, ".git/config");
    expect(readFileSync(cfg, "utf8")).toContain(url);
    writeFileSync(cfg, readFileSync(cfg, "utf8").replace(url, "https://untrusted.invalid/project"));
    expect(await syncGitHubRepo(workspace, input, token)).toHaveProperty("error");
    const calls = readFileSync(log, "utf8");
    expect(calls).toContain("auth cwd=");
    expect(calls).not.toContain(`auth cwd=${workspace}`);
    expect(calls + readFileSync(cfg, "utf8")).not.toMatch(/Authorization:|fixture-only-secret/i);
    expect(calls).not.toContain(encoded);
  },
);

it(
  "hydrates a remote pinned checkout without sending the credential or header to the driver",
  { timeout: 20_000 },
  async () => {
    const { workspace, local, base } = fixture();
    const driver = createScopedWorkspaceDriver(workspace);
    const handle = await driver.start({
      sandboxId: "remote",
      workspaceDir: workspace,
      sdkDir: workspace,
      accessToken: "",
      refreshToken: "",
    });
    const original = driver.exec;
    const sent: string[] = [];
    driver.exec = async (lease, command, timeout, env) => {
      sent.push(JSON.stringify({ command, env }));
      if (command[3] === "upload") sent.push(Buffer.from(command[4] ?? "", "base64").toString());
      return original(
        lease,
        command.map((c) => c.replace("/workspace/repos/", `${workspace}/repos/`)),
        timeout,
        env,
      );
    };
    const result = await syncGitHubRepo(workspace, { ...input, branch: base }, token, {
      driver,
      handle,
    });
    expect(result).toMatchObject({ ok: true, branch: "HEAD" });
    expect(readFileSync(join(local, "file"), "utf8")).toBe("before");
    expect(sent.join("")).not.toMatch(/Authorization:|fixture-only-secret/i);
    expect(sent.join("")).not.toContain(encoded);
  },
);
