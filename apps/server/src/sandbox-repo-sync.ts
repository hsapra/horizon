import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { type SandboxDriver, type SandboxHandle, safeWorkspacePath } from "@horizon/sandbox";
import type { SandboxRepoSyncInput } from "./sandbox-manager.js";

const run = promisify(execFile);

// This runs without any GitHub credentials, even in an existing checkout whose
// config, hooks, URL rewrites and filters are controlled by workspace code.
const checkout = `
set -eu
target=$1 url=$2 source=$3 ref=$4 pin=$5
export GIT_TERMINAL_PROMPT=0 GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
export GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
if [ "$source" = "$url" ]; then export GIT_ALLOW_PROTOCOL=https; else export GIT_ALLOW_PROTOCOL=file; fi
mkdir -p "$(dirname "$target")"
if [ -d "$target/.git" ]; then
  cd "$target"
  [ "$(git remote get-url origin)" = "$url" ] || exit 42
  git fetch -q --depth=1 --no-recurse-submodules -- "$source" "\${ref:-HEAD}"
  if [ -n "$pin" ]; then
    git checkout -q --detach FETCH_HEAD
  elif [ -n "$ref" ]; then
    git checkout -q -B "$ref" FETCH_HEAD
  else
    git reset -q --hard FETCH_HEAD
  fi
else
  if [ -n "$pin" ]; then
    git init -q "$target"
    cd "$target"
    git remote add origin "$url"
    git fetch -q --depth=1 -- "$source" "$pin"
    git checkout -q --detach FETCH_HEAD
  else
    if [ -n "$ref" ]; then set -- --branch "$ref"; else set --; fi
    git clone -q --no-local --depth=1 "$@" -- "$source" "$target"
    cd "$target"
    git remote set-url origin "$url"
  fi
fi
if [ -n "$pin" ]; then [ "$(git rev-parse HEAD)" = "$pin" ]; fi
git rev-parse --abbrev-ref HEAD
git rev-parse --short HEAD
ls -1 | head -n 40
`;

type Remote = { driver: SandboxDriver; handle: SandboxHandle };

async function remoteExec(remote: Remote, command: string[], timeout: number) {
  const result = await remote.driver.exec(remote.handle, command, timeout);
  if (result.exitCode !== 0 || result.timedOut) throw new Error("Remote git operation failed");
  return result.stdout;
}

// Cloud drivers only expose exec. Transfer the shallow Git objects, never the
// host's credential, configuration or a checkout containing a working tree.
async function uploadMirror(remote: Remote, dir: string, dest: string) {
  const archive = join(dir, "source.tar");
  await run(
    "tar",
    ["-cf", archive, "--exclude=./config", "--exclude=./hooks", "-C", join(dir, "source"), "."],
    { timeout: 15_000 },
  );
  if ((await stat(archive)).size > 32 * 1024 * 1024) throw new Error("Snapshot too large");
  const deadline = Date.now() + 90_000;
  await remoteExec(remote, ["mkdir", "-m", "700", dest], 5_000);
  for await (const chunk of createReadStream(archive, { highWaterMark: 90 * 1024 })) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error("Snapshot upload timed out");
    await remoteExec(
      remote,
      [
        "sh",
        "-c",
        'printf %s "$1" | base64 -d >> "$2/source.tar"',
        "upload",
        chunk.toString("base64"),
        dest,
      ],
      remaining,
    );
  }
  await remoteExec(remote, ["tar", "-xf", `${dest}/source.tar`, "-C", dest], 15_000);
}

export async function syncGitHubRepo(
  workspace: string,
  input: SandboxRepoSyncInput,
  token: string | undefined,
  remote?: Remote,
): Promise<Record<string, unknown>> {
  const owner = input.owner.trim();
  const repo = input.repo.trim();
  const folder = (input.dir?.trim() || repo).replace(/[^a-zA-Z0-9._-]+/g, "-");
  if (
    [owner, repo, folder].some(
      (s) => !/^[a-zA-Z0-9._-]+$/.test(s) || s === "." || s === ".." || s === ".git",
    )
  ) {
    return { error: "Invalid GitHub owner, repo name or directory" };
  }
  const ref = input.branch?.trim() ?? "";
  if (ref.startsWith("-") || /[:\s\0]/.test(ref)) return { error: "Invalid Git revision" };
  const pin = /^[a-f0-9]{40}$/i.test(ref) ? ref.toLowerCase() : "";
  const path = `repos/${folder}`;
  const url = `https://github.com/${owner}/${repo}.git`;
  const env = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
  };
  let dir: string | undefined;
  let uploaded: string | undefined;
  let stage = "prepare";
  try {
    const target = remote ? `/workspace/${path}` : safeWorkspacePath(workspace, path);
    const apply = async (source: string) => {
      const args = ["-c", checkout, "checkout", target, url, source, pin || ref, pin];
      const stdout = remote
        ? await remoteExec(remote, ["sh", ...args], 90_000)
        : (await run("sh", args, { cwd: workspace, env, timeout: 60_000 })).stdout;
      const [branch, commit, ...topLevel] = stdout.trim().split("\n");
      if (!branch || !commit) throw new Error("Missing Git revision");
      return { ok: true, path, repo: `${owner}/${repo}`, branch, commit, topLevel };
    };
    if (remote && !pin) {
      // Public repos can be cloned directly without staging them on the host.
      const publicResult = await apply(url).catch(() => undefined);
      if (publicResult) return publicResult;
      if (!token)
        return { error: "Remote Git sync failed. Check repository, branch and GitHub access." };
    }

    stage = "fetch";
    dir = await mkdtemp(join(tmpdir(), "horizon-fetch-"));
    const source = join(dir, "source");
    // Only a fresh bare repository can see the header. Never authenticate a
    // command in a crew checkout or read the crew's HOME / git configuration.
    const auth = token
      ? {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${url}.extraheader`,
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
        }
      : {};
    const fetch = {
      cwd: dir,
      env: {
        ...env,
        HOME: dir,
        GIT_CEILING_DIRECTORIES: dir,
        GIT_ALLOW_PROTOCOL: "https",
        ...auth,
      },
      timeout: 60_000,
    };
    const flags = ["-c", "http.followRedirects=false"];
    if (pin) {
      await run("git", ["init", "--bare", "--initial-branch=pinned", source], { cwd: dir, env });
      await run(
        "git",
        [...flags, "-C", source, "fetch", "--depth=1", "--", url, `${pin}:refs/heads/pinned`],
        fetch,
      );
    } else {
      await run(
        "git",
        [
          ...flags,
          "clone",
          "--bare",
          "--depth=1",
          ...(ref ? ["--branch", ref] : []),
          "--",
          url,
          source,
        ],
        fetch,
      );
    }
    if (remote) {
      stage = "transfer";
      uploaded = `/tmp/horizon-source-${randomUUID()}`;
      await uploadMirror(remote, dir, uploaded);
    }
    stage = "checkout";
    return await apply(uploaded ?? source);
  } catch {
    // execFile errors may contain the entire command and arbitrary stderr.
    if (stage === "transfer")
      return {
        error:
          "Remote Git transfer failed. Check tar, base64 and the 32 MiB / 90 second upload limits.",
      };
    return {
      error: `Failed to ${stage} ${owner}/${repo}. Check GitHub access, revision and checkout.`,
    };
  } finally {
    if (remote && uploaded)
      await remoteExec(remote, ["rm", "-rf", uploaded], 5_000).catch(() => {});
    if (dir) await rm(dir, { recursive: true, force: true });
  }
}
