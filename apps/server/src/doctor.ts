import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { detectLocalSandboxDriver } from "@horizon/sandbox";

const execFileAsync = promisify(execFile);

export interface DetectedCliModel {
  readonly id: string;
  readonly label: string;
}

export interface DetectedCliStatus {
  readonly id: "anthropic" | "openai" | "gemini";
  readonly binary: "claude" | "codex" | "agy" | "gemini";
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly loginCommand: string;
  readonly models?: readonly DetectedCliModel[];
}

export interface GitHubCliStatus {
  readonly installed: boolean;
  readonly authenticated: boolean;
  readonly login?: string;
}

export interface HostDoctorReport {
  readonly nodeVersion: string;
  readonly nodeOk: boolean;
  readonly sandbox: { readonly kind: string; readonly binary: string } | null;
  readonly ollamaReachable: boolean;
  readonly ollamaModels: readonly string[];
  readonly proxyActive: boolean;
  readonly clis: readonly DetectedCliStatus[];
  readonly githubCli?: GitHubCliStatus;
}

const CLI_SPECS: readonly {
  readonly id: DetectedCliStatus["id"];
  readonly binary: DetectedCliStatus["binary"];
  readonly authArgs: readonly string[];
  readonly loginCommand: string;
}[] = [
  {
    id: "anthropic",
    binary: "claude",
    authArgs: ["auth", "status"],
    loginCommand: "claude auth login",
  },
  {
    id: "openai",
    binary: "codex",
    authArgs: ["login", "status"],
    loginCommand: "codex login",
  },
  {
    id: "gemini",
    binary: "agy",
    authArgs: ["models"],
    loginCommand: "agy login",
  },
];

function parseAgyModels(output: string): readonly DetectedCliModel[] {
  const models: DetectedCliModel[] = [];
  for (const rawLine of output.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("Fetching ")) {
      continue;
    }
    const parts = line.split("\t");
    const id = parts[0]?.trim();
    const label = parts[1]?.trim();
    if (id && label && !id.includes(" ")) {
      models.push({ id, label });
    }
  }
  return models;
}

export function resolveCliExecutable(binary: string): string {
  const home = homedir();
  for (const dir of [
    join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    join(home, ".npm-global", "bin"),
  ]) {
    const candidate = join(dir, binary);
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return binary;
}

async function probeCommand(
  binary: string,
  args: readonly string[],
  timeoutMs = 3_500,
): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(resolveCliExecutable(binary), [...args], {
      timeout: timeoutMs,
    });
    return { ok: true, out: `${stdout}\n${stderr}`.trim() };
  } catch {
    return { ok: false, out: "" };
  }
}

async function probeGitHubCli(): Promise<GitHubCliStatus> {
  const ver = await probeCommand("gh", ["--version"]);
  if (!ver.ok) {
    return { installed: false, authenticated: false };
  }
  const auth = await probeCommand("gh", ["auth", "status"]);
  const loggedOut = /not logged in|no oauth token|authentication failed/i.test(auth.out);
  if (!auth.ok || loggedOut) {
    return { installed: true, authenticated: false };
  }
  const match =
    /account\s+([a-zA-Z0-9_-]+)/i.exec(auth.out) ??
    /Logged in to [^\s]+ as ([a-zA-Z0-9_-]+)/i.exec(auth.out);
  let login = match?.[1];
  if (!login) {
    const whoami = await probeCommand("gh", ["api", "user", "--jq", ".login"]);
    if (whoami.ok && whoami.out) {
      login = whoami.out.split(/\s+/)[0];
    }
  }
  return {
    installed: true,
    authenticated: true,
    ...(login ? { login } : {}),
  };
}

/**
 * Reads the active GitHub CLI OAuth token strictly on the host appliance.
 * Callers MUST store it in the encrypted host vault and never return it over HTTP.
 */
export async function readGitHubCliToken(): Promise<string | null> {
  try {
    const { stdout } = await execFileAsync(resolveCliExecutable("gh"), ["auth", "token"], {
      timeout: 3_000,
    });
    const token = stdout.trim();
    return token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

export async function runHostDoctor(
  fetchImpl: typeof fetch = fetch,
  skipCliProbes = false,
): Promise<HostDoctorReport> {
  const major = Number(process.versions.node.split(".")[0]);
  const driver = await detectLocalSandboxDriver();

  let ollamaReachable = false;
  let ollamaModels: string[] = [];
  try {
    const res = await fetchImpl("http://127.0.0.1:11434/api/tags", {
      signal: AbortSignal.timeout(400),
    });
    if (res.ok) {
      ollamaReachable = true;
      const body = (await res.json()) as { models?: { name?: string }[] };
      ollamaModels = (body.models ?? []).map((m) => m.name ?? "").filter((name) => name.length > 0);
    }
  } catch {
    ollamaReachable = false;
  }

  const clis: DetectedCliStatus[] = skipCliProbes
    ? CLI_SPECS.map((s) => ({
        id: s.id,
        binary: s.binary,
        installed: false,
        authenticated: false,
        loginCommand: s.loginCommand,
      }))
    : await Promise.all(
        CLI_SPECS.map(async (spec) => {
          if (spec.id === "gemini") {
            const agyVer = await probeCommand("agy", ["--version"], 3_500);
            if (agyVer.ok) {
              const auth = await probeCommand("agy", ["models"], 5_000);
              const loggedOut = /not logged in|unauthenticated|login required|sign in/i.test(
                auth.out,
              );
              const models = auth.ok ? parseAgyModels(auth.out) : [];
              return {
                id: "gemini" as const,
                binary: "agy" as const,
                installed: true,
                authenticated: auth.ok && !loggedOut,
                loginCommand: "agy login",
                ...(models.length > 0 ? { models } : {}),
              };
            }
            const gemVer = await probeCommand("gemini", ["--version"]);
            if (gemVer.ok) {
              return {
                id: "gemini" as const,
                binary: "gemini" as const,
                installed: true,
                authenticated: true,
                loginCommand: "gemini auth login",
              };
            }
            return {
              id: "gemini" as const,
              binary: "agy" as const,
              installed: false,
              authenticated: false,
              loginCommand: "agy login",
            };
          }
          const ver = await probeCommand(spec.binary, ["--version"]);
          if (!ver.ok) {
            return {
              id: spec.id,
              binary: spec.binary,
              installed: false,
              authenticated: false,
              loginCommand: spec.loginCommand,
            };
          }
          const auth = await probeCommand(spec.binary, spec.authArgs);
          const loggedOut = /not logged in|unauthenticated|login required/i.test(auth.out);
          return {
            id: spec.id,
            binary: spec.binary,
            installed: true,
            authenticated: auth.ok && !loggedOut,
            loginCommand: spec.loginCommand,
          };
        }),
      );

  const githubCli: GitHubCliStatus = skipCliProbes
    ? { installed: false, authenticated: false }
    : await probeGitHubCli();

  return {
    nodeVersion: process.versions.node,
    nodeOk: major >= 22,
    sandbox: driver ? { kind: driver.kind, binary: driver.binary } : null,
    ollamaReachable,
    ollamaModels,
    proxyActive: true,
    clis,
    githubCli,
  };
}

export async function testModelProvider(
  input: {
    readonly provider: "anthropic" | "openai" | "gemini" | "ollama" | "openrouter";
    readonly mode: "cli" | "api_key" | "local";
    readonly apiKey?: string;
    readonly baseUrl?: string;
  },
  fetchImpl: typeof fetch = fetch,
): Promise<{
  readonly healthy: boolean;
  readonly detail: string;
  readonly models?: readonly string[];
}> {
  if (input.provider === "ollama" || input.mode === "local") {
    try {
      const res = await fetchImpl("http://127.0.0.1:11434/api/tags", {
        signal: AbortSignal.timeout(1_500),
      });
      if (!res.ok) {
        return { healthy: false, detail: `Ollama returned HTTP ${res.status}` };
      }
      const body = (await res.json()) as { models?: { name?: string }[] };
      const models = (body.models ?? []).map((m) => m.name ?? "").filter(Boolean);
      return {
        healthy: true,
        detail:
          models.length > 0
            ? `Ollama ready (${models.length} local models).`
            : "Ollama reachable (pull a model to start).",
        models,
      };
    } catch {
      return { healthy: false, detail: "Ollama is not reachable on 127.0.0.1:11434." };
    }
  }

  if (input.mode === "cli") {
    const report = await runHostDoctor(fetchImpl);
    const cli = report.clis.find((c) => c.id === input.provider);
    if (!cli?.installed) {
      return { healthy: false, detail: `${input.provider} CLI is not installed on this host.` };
    }
    return cli.authenticated
      ? { healthy: true, detail: `${cli.binary} CLI is signed in and ready.` }
      : { healthy: false, detail: `Run \`${cli.loginCommand}\` to sign in.` };
  }

  const key = input.apiKey?.trim() ?? "";
  if (key.length < 10) {
    return { healthy: false, detail: "Enter a valid API key." };
  }
  return { healthy: true, detail: `${input.provider} API key saved to host vault.` };
}

export async function testOrgConnector(
  connector: "slack" | "github" | "teams",
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly healthy: boolean; readonly detail: string; readonly account?: string }> {
  const secret = token.trim();
  if (!secret) {
    return { healthy: false, detail: "Token or webhook URL is required." };
  }

  if (connector === "teams") {
    if (secret.startsWith("https://")) {
      try {
        const parsed = new URL(secret);
        return {
          healthy: true,
          detail: `Microsoft Teams webhook saved (${parsed.hostname}).`,
          account: parsed.hostname,
        };
      } catch {
        return { healthy: false, detail: "Enter a valid HTTPS Microsoft Teams webhook URL." };
      }
    }
    return secret.length >= 16
      ? { healthy: true, detail: "Microsoft Teams bot token saved to host vault." }
      : { healthy: false, detail: "Enter a Teams HTTPS webhook URL or bot token." };
  }

  if (connector === "slack") {
    try {
      const res = await fetchImpl("https://slack.com/api/auth.test", {
        method: "POST",
        headers: { authorization: `Bearer ${secret}` },
        signal: AbortSignal.timeout(4_000),
      });
      if (!res.ok) {
        return { healthy: false, detail: `Slack returned HTTP ${res.status}` };
      }
      const data = (await res.json()) as { ok?: boolean; error?: string; team?: string };
      if (!data.ok) {
        return { healthy: false, detail: `Slack auth failed: ${data.error ?? "invalid_auth"}` };
      }
      return {
        healthy: true,
        detail: `Connected to Slack workspace${data.team ? ` "${data.team}"` : ""}.`,
        ...(data.team ? { account: data.team } : {}),
      };
    } catch (err) {
      return {
        healthy: false,
        detail: err instanceof Error ? err.message : "Could not reach Slack API",
      };
    }
  }

  try {
    const res = await fetchImpl("https://api.github.com/user", {
      headers: {
        authorization: `Bearer ${secret}`,
        accept: "application/vnd.github+json",
        "user-agent": "horizon-control-plane/0.1",
      },
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) {
      return { healthy: false, detail: `GitHub auth failed (HTTP ${res.status})` };
    }
    const data = (await res.json()) as { login?: string };
    return {
      healthy: true,
      detail: `Connected to GitHub${data.login ? ` as @${data.login}` : ""}.`,
      ...(data.login ? { account: data.login } : {}),
    };
  } catch (err) {
    return {
      healthy: false,
      detail: err instanceof Error ? err.message : "Could not reach GitHub API",
    };
  }
}
