import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { DEFAULT_CONNECTOR_REGISTRY, type OrgConnectorId } from "@horizon/proxy";
import { detectLocalSandboxDriver } from "@horizon/sandbox";
import { REASONING_EFFORTS, type ReasoningEffort } from "./llm-adapter.js";

const execFileAsync = promisify(execFile);

/** Each effort's `modelId` is the `--model` value that runs it; agy gives each effort its own id. */
export interface DetectedCliModel {
  readonly id: string;
  readonly label: string;
  readonly efforts: readonly { readonly effort: ReasoningEffort; readonly modelId: string }[];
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

function asEffort(value: string): ReasoningEffort | null {
  return REASONING_EFFORTS.find((e) => e === value.toLowerCase()) ?? null;
}

function uniformEfforts(id: string, efforts: readonly string[]): DetectedCliModel["efforts"] {
  return efforts.flatMap((e) => {
    const effort = asEffort(e);
    return effort ? [{ effort, modelId: id }] : [];
  });
}

/** `agy models` prints `<id>\t<label>`, one row per effort variant (`gemini-4-neon-high`). */
function parseAgyModels(output: string): readonly DetectedCliModel[] {
  const byBase = new Map<
    string,
    { label: string; efforts: DetectedCliModel["efforts"][number][] }
  >();
  for (const rawLine of output.split("\n")) {
    const [id = "", label = ""] = rawLine
      .trim()
      .split("\t")
      .map((part) => part.trim());
    if (!id || !label || id.includes(" ")) {
      continue;
    }
    const suffix = /^(.*)-([a-z]+)$/.exec(id);
    const effort = suffix?.[2] ? asEffort(suffix[2]) : null;
    const baseId = effort && suffix?.[1] ? suffix[1] : id;
    const entry = byBase.get(baseId) ?? {
      label: effort ? label.replace(/\s*\([^)]*\)$/, "") : label,
      efforts: [],
    };
    if (effort) {
      entry.efforts.push({ effort, modelId: id });
    }
    byBase.set(baseId, entry);
  }
  return [...byBase].map(([id, entry]) => ({
    id,
    label: entry.label,
    efforts: REASONING_EFFORTS.flatMap((e) => entry.efforts.filter((v) => v.effort === e)),
  }));
}

/** Claude Code answers an `initialize` control request with every model it can run. */
function parseClaudeModels(output: string): readonly DetectedCliModel[] {
  for (const line of output.split("\n")) {
    if (!line.includes('"control_response"')) {
      continue;
    }
    const parsed = JSON.parse(line) as {
      response?: {
        response?: {
          models?: {
            value: string;
            displayName?: string;
            supportsEffort?: boolean;
            supportedEffortLevels?: string[];
          }[];
        };
      };
    };
    // `default` is a pointer at another listed model, not a model of its own.
    return (parsed.response?.response?.models ?? [])
      .filter((m) => m.value && m.value !== "default")
      .map((m) => ({
        id: m.value,
        label: m.displayName?.trim() || m.value,
        efforts: m.supportsEffort ? uniformEfforts(m.value, m.supportedEffortLevels ?? []) : [],
      }));
  }
  return [];
}

function parseCodexModels(output: string): readonly DetectedCliModel[] {
  const parsed = JSON.parse(output) as {
    models?: {
      slug: string;
      display_name?: string;
      visibility?: string;
      supported_reasoning_levels?: { effort: string }[];
    }[];
  };
  return (parsed.models ?? [])
    .filter((m) => m.visibility === "list")
    .map((m) => ({
      id: m.slug,
      label: m.display_name?.trim() || m.slug,
      efforts: uniformEfforts(
        m.slug,
        (m.supported_reasoning_levels ?? []).map((l) => l.effort),
      ),
    }));
}

async function listClaudeModels(): Promise<readonly DetectedCliModel[]> {
  const run = execFileAsync(
    resolveCliExecutable("claude"),
    [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--setting-sources",
      "",
      "--no-session-persistence",
    ],
    { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
  );
  run.child.stdin?.end(
    `${JSON.stringify({ type: "control_request", request_id: "models", request: { subtype: "initialize" } })}\n`,
  );
  return parseClaudeModels((await run).stdout);
}

async function listCodexModels(): Promise<readonly DetectedCliModel[]> {
  const { stdout } = await execFileAsync(resolveCliExecutable("codex"), ["debug", "models"], {
    timeout: 10_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  return parseCodexModels(stdout);
}

const CLI_SPECS: readonly {
  readonly id: DetectedCliStatus["id"];
  readonly binary: DetectedCliStatus["binary"];
  readonly authArgs: readonly string[];
  readonly loginCommand: string;
  readonly listModels?: () => Promise<readonly DetectedCliModel[]>;
}[] = [
  {
    id: "anthropic",
    binary: "claude",
    authArgs: ["auth", "status"],
    loginCommand: "claude auth login",
    listModels: listClaudeModels,
  },
  {
    id: "openai",
    binary: "codex",
    authArgs: ["login", "status"],
    loginCommand: "codex login",
    listModels: listCodexModels,
  },
  {
    id: "gemini",
    binary: "agy",
    authArgs: ["models"],
    loginCommand: "agy login",
  },
];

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

  const probeOllama = async (): Promise<{
    readonly reachable: boolean;
    readonly models: readonly string[];
  }> => {
    try {
      const res = await fetchImpl("http://127.0.0.1:11434/api/tags", {
        signal: AbortSignal.timeout(400),
      });
      if (res.ok) {
        const body = (await res.json()) as { models?: { name?: string }[] };
        return {
          reachable: true,
          models: (body.models ?? []).map((m) => m.name ?? "").filter((name) => name.length > 0),
        };
      }
    } catch {
      // Ollama is not reachable on localhost.
    }
    return { reachable: false, models: [] };
  };

  const [driver, ollama, clis, githubCli] = await Promise.all([
    detectLocalSandboxDriver(),
    probeOllama(),
    skipCliProbes
      ? Promise.resolve<DetectedCliStatus[]>(
          CLI_SPECS.map((s) => ({
            id: s.id,
            binary: s.binary,
            installed: false,
            authenticated: false,
            loginCommand: s.loginCommand,
          })),
        )
      : Promise.all(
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
            const authenticated = auth.ok && !loggedOut;
            // An unreadable model list leaves the picker on its static list.
            const models =
              authenticated && spec.listModels ? await spec.listModels().catch(() => []) : [];
            return {
              id: spec.id,
              binary: spec.binary,
              installed: true,
              authenticated,
              loginCommand: spec.loginCommand,
              ...(models.length > 0 ? { models } : {}),
            };
          }),
        ),
    skipCliProbes
      ? Promise.resolve<GitHubCliStatus>({ installed: false, authenticated: false })
      : probeGitHubCli(),
  ]);

  return {
    nodeVersion: process.versions.node,
    nodeOk: major >= 22,
    sandbox: driver ? { kind: driver.kind, binary: driver.binary } : null,
    ollamaReachable: ollama.reachable,
    ollamaModels: ollama.models,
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
  connector: OrgConnectorId,
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly healthy: boolean; readonly detail: string; readonly account?: string }> {
  const plugin = DEFAULT_CONNECTOR_REGISTRY.get(connector);
  if (!plugin) {
    return { healthy: false, detail: `Unsupported connector: ${connector}` };
  }
  return plugin.verify(token, fetchImpl);
}
