import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { createGlobalEventBus } from "@horizon/bus";
import { HorizonProxyClient, createHorizonProxyServer } from "@horizon/proxy";
import { EntityMailbox, createFleetKernel, createRuntimeStore, runDurable } from "@horizon/runtime";
import { createContainerDriver, writePythonSdk } from "@horizon/sandbox";
import { createOrgWiki } from "@horizon/wiki";
import { callLocalClaudeCli } from "./claude-provider.js";

const execFileAsync = promisify(execFile);

export interface DemoOptions {
  readonly goal: string;
  readonly useDocker: boolean;
  readonly model: string;
  readonly workDir?: string;
}

interface DynamicCrewmateSpec {
  readonly role: string;
  readonly kind: "code" | "review";
  readonly wave: number;
  readonly task: string;
  readonly requestedTools: readonly string[];
  readonly budgetUsd: number;
}

interface DynamicFleetPlan {
  readonly rationale: string;
  readonly crewmates: readonly DynamicCrewmateSpec[];
}

/**
 * End-to-end Dynamic Fleet Orchestration demo:
 * - Runs a $0 deterministic Python scan script inside the sandbox
 * - Asks the Crew's Fleet Orchestrator to dynamically design the fleet (how many crewmates,
 *   which run in parallel waves, which tools and budgets each needs)
 * - Executes that fleet through `FleetKernel` (enforcing maxConcurrent, maxDepth, budget carving,
 *   and strict tool subset attenuation) and writes a structured `trajectory.json` for Meta-Loops!
 */
export async function runEngineeringCrewDemo(options: DemoOptions): Promise<void> {
  const runId = `run_dyn_${randomUUID().slice(0, 8)}`;
  const baseDir = options.workDir ?? join(tmpdir(), `horizon-demo-${runId}`);
  const repoDir = join(baseDir, "workspace");
  const sdkDir = join(baseDir, "sdk");
  const wikiDir = join(baseDir, "org-wiki");
  mkdirSync(repoDir, { recursive: true });
  writePythonSdk(sdkDir);
  writeFileSync(
    join(repoDir, "README.md"),
    `# Demo Target Repo\n\nGoal: ${options.goal}\n`,
    "utf8",
  );

  const bus = createGlobalEventBus();
  bus.subscribe("*", (evt) => {
    process.stdout.write(
      `[bus #${evt.seq}] ${evt.topic} (${evt.sourcePrincipal}) ${JSON.stringify(evt.payload)}\n`,
    );
  });

  const store = createRuntimeStore(join(baseDir, "runtime-state.json"));
  const mailbox = new EntityMailbox();
  const wiki = createOrgWiki(wikiDir);
  const trajectorySteps: Record<string, unknown>[] = [];

  const proxy = createHorizonProxyServer({
    credentials: {
      getServiceSecret: (c) => (c === "repo" ? "host_scoped_ok" : undefined),
      getPersonalSecret: () => undefined,
    },
    tools: [
      {
        name: "repo.listFiles",
        connector: "repo",
        scope: "service",
        effect: "read",
        async handler() {
          return { files: readdirSync(repoDir).sort() };
        },
      },
      {
        name: "wiki.record",
        connector: "repo",
        scope: "service",
        effect: "write",
        async handler({ args }) {
          const page = wiki.writePage("entities/demo-repo", {
            title: "Demo Repo Verification",
            visibility: "org-shared",
            ownerCrew: "crew/engineering",
            body: String(args.summary ?? ""),
            reason: "Recorded by dynamic fleet crewmate",
          });
          return { path: page.path };
        },
      },
    ],
    llmHandler: (req) => callLocalClaudeCli(req),
    onTelemetry(evt) {
      process.stdout.write(
        `[llm-proxy] ${evt.responsibilityId} model=${evt.model} status=${evt.status} cost=$${evt.costUsd.toFixed(4)} (${evt.latencyMs}ms)\n`,
      );
    },
  });

  const sockBase = process.platform === "win32" ? tmpdir() : "/tmp";
  const sockDir = mkdtempSync(join(sockBase, "hrz-"));
  const socketPath = join(sockDir, "p.sock");
  const proxyTarget = options.useDocker
    ? await proxy.listen({ port: 0, host: "0.0.0.0" })
    : await proxy.listen({ unixSocket: socketPath });
  const dockerProxyUrl = options.useDocker
    ? proxyTarget.replace("http://0.0.0.0:", "http://host.docker.internal:")
    : undefined;
  const hostTransport = options.useDocker
    ? { baseUrl: proxyTarget.replace("0.0.0.0", "127.0.0.1") }
    : { unixSocket: socketPath };

  const scanTokens = proxy.issueRunTokens({
    runId: `${runId}_scan`,
    crewId: "crew/engineering",
    responsibilityId: "script-scan",
    goalId: "goal-ship-feature",
    authMode: "service-only",
    allowedTools: ["repo.listFiles"],
    budgetCapUsd: 0.0,
  });

  const dockerDriver = options.useDocker ? createContainerDriver("oci", "docker") : null;
  let containerHandle: Awaited<ReturnType<NonNullable<typeof dockerDriver>["start"]>> | null = null;

  async function execInSandbox(
    command: readonly string[],
  ): Promise<{ exitCode: number; stdout: string; stderr: string }> {
    if (dockerDriver && containerHandle) {
      return dockerDriver.exec(containerHandle, command, 30_000);
    }
    try {
      const [bin, ...args] = command;
      const { stdout, stderr } = await execFileAsync(bin ?? "python3", args, {
        cwd: repoDir,
        env: {
          PYTHONPATH: sdkDir,
          HORIZON_PROXY_SOCKET: socketPath,
          HORIZON_ACCESS_TOKEN: scanTokens.accessToken,
          HORIZON_REFRESH_TOKEN: scanTokens.refreshToken,
        },
        timeout: 30_000,
      });
      return { exitCode: 0, stdout, stderr };
    } catch (err) {
      const e = err as { code?: number; stdout?: string; stderr?: string };
      return {
        exitCode: typeof e.code === "number" ? e.code : 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? String(err),
      };
    }
  }

  try {
    if (dockerDriver && dockerProxyUrl) {
      process.stdout.write("[sandbox] Starting isolated Docker container (python:3.12-slim)...\n");
      containerHandle = await dockerDriver.start({
        sandboxId: runId,
        workspaceDir: repoDir,
        sdkDir,
        proxyUrl: dockerProxyUrl,
        accessToken: scanTokens.accessToken,
        refreshToken: scanTokens.refreshToken,
        image: "python:3.12-slim",
      });
    }

    const kernel = createFleetKernel({
      totalBudgetUsd: 1.5,
      limits: { maxConcurrent: 3, maxTotalSpawns: 4, maxDepth: 1 },
      onSpawn(rec) {
        trajectorySteps.push({
          kind: "crewmate",
          childRunId: rec.childRunId,
          role: rec.role,
          allowedTools: rec.allowedTools,
          costUsd: rec.actualCostUsd,
          latencyMs: rec.latencyMs,
        });
      },
    });
    const rootCap = {
      runId,
      allowedTools: ["repo.listFiles", "wiki.record"] as const,
      depth: 0,
    };

    await runDurable(
      store,
      mailbox,
      { runId, crewId: "crew/engineering", entityKey: `repo:${baseDir}` },
      async (ctx) => {
        // 1. $0 deterministic scan inside sandbox
        const scan = await ctx.step("scan_script", async () => {
          const startedAt = Date.now();
          const py =
            'import json, os, horizon_rpc as h; assert "ANTHROPIC_API_KEY" not in os.environ; print(json.dumps(h.call("repo.listFiles")["result"]))';
          const res = await execInSandbox(["python3", "-c", py]);
          if (res.exitCode !== 0) {
            throw new Error(`Scan failed: ${res.stderr}`);
          }
          const parsed = JSON.parse(res.stdout) as { files: string[] };
          trajectorySteps.push({
            kind: "script",
            script: "scan_repo.py",
            costUsd: 0,
            latencyMs: Date.now() - startedAt,
          });
          await bus.publish({
            topic: "crew.engineering.script.done",
            sourcePrincipal: "script/scan_repo.py",
            targetScope: runId,
            payload: { tokens: 0, files: parsed.files },
          });
          return parsed;
        });

        // 2. Dynamic Fleet Orchestrator decides fleet shape on its own!
        const plan = await ctx.step("dynamic_fleet_orchestrator", async () => {
          const orchClient = new HorizonProxyClient({
            transport: hostTransport,
            ...proxy.issueRunTokens({
              runId: `${runId}_orchestrator`,
              crewId: "crew/engineering",
              responsibilityId: "fleet-orchestrator",
              goalId: "goal-ship-feature",
              authMode: "service-only",
              allowedTools: ["repo.listFiles"],
              budgetCapUsd: 0.3,
            }),
          });
          const reply = await orchClient.chat({
            model: options.model,
            estimatedMaxCostUsd: 0.15,
            messages: [
              {
                role: "user",
                content: `You are Horizon's Dynamic Fleet Orchestrator. Existing workspace files: ${scan.files.join(", ")}.\nGoal: ${options.goal}\nDecide the SMALLEST effective fleet (1 to 3 crewmates total, organized into sequential waves 1, 2...). Crewmates in the same wave run in parallel. Available tools: ["repo.listFiles","wiki.record"]. Return ONLY valid JSON: {"rationale":"...","crewmates":[{"role":"...","kind":"code"|"review","wave":1,"task":"...","requestedTools":["repo.listFiles"],"budgetUsd":0.25}]}.`,
              },
            ],
          });
          const parsed = JSON.parse(extractJsonObject(reply.content)) as DynamicFleetPlan;
          await bus.publish({
            topic: "crew.fleet.planned",
            sourcePrincipal: "crew/engineering/orchestrator",
            targetScope: runId,
            payload: {
              rationale: parsed.rationale,
              count: parsed.crewmates.length,
              roles: parsed.crewmates.map((c) => `${c.role}(w${c.wave})`),
            },
          });
          return parsed;
        });

        // 3. Execute the orchestrator's chosen waves dynamically through FleetKernel
        const waves = [...new Set(plan.crewmates.map((c) => c.wave))].sort((a, b) => a - b);
        const priorNotes: string[] = [];

        for (const wave of waves) {
          const waveSpecs = plan.crewmates.filter((c) => c.wave === wave);
          const waveOutputs = await Promise.all(
            waveSpecs.map((spec) =>
              kernel.spawn(
                rootCap,
                {
                  role: spec.role,
                  task: spec.task,
                  requestedTools: spec.requestedTools.filter((t) =>
                    rootCap.allowedTools.includes(t as "repo.listFiles" | "wiki.record"),
                  ),
                  budgetUsd: Math.min(0.4, Math.max(0.05, spec.budgetUsd)),
                },
                async (child, budgetCapUsd) => {
                  const childClient = new HorizonProxyClient({
                    transport: hostTransport,
                    ...proxy.issueRunTokens({
                      runId: child.runId,
                      crewId: "crew/engineering",
                      responsibilityId: `crewmate:${spec.role}`,
                      goalId: "goal-ship-feature",
                      authMode: "service-only",
                      allowedTools: child.allowedTools,
                      budgetCapUsd,
                    }),
                  });

                  const currentFiles = readdirSync(repoDir)
                    .filter((f) => f.endsWith(".py") || f.endsWith(".md"))
                    .map((f) => `### ${f}\n${readFileSync(join(repoDir, f), "utf8")}`)
                    .join("\n\n");

                  if (spec.kind === "code") {
                    const reply = await childClient.chat({
                      model: options.model,
                      estimatedMaxCostUsd: Math.min(budgetCapUsd, 0.2),
                      messages: [
                        {
                          role: "user",
                          content: `You are dynamically spawned crewmate "${spec.role}".\nTask: ${spec.task}\nGoal: ${options.goal}\nPrior context:\n${currentFiles}\n${priorNotes.join("\n")}\nReturn ONLY valid JSON: {"files":[{"path":"...","content":"..."}]} using Python stdlib + unittest.`,
                        },
                      ],
                    });
                    const bundle = JSON.parse(extractJsonObject(reply.content)) as {
                      files: { path: string; content: string }[];
                    };
                    for (const f of bundle.files) {
                      const safe = f.path.replace(/^\/+/, "").replace(/\.\./g, "");
                      writeFileSync(join(repoDir, safe), f.content, "utf8");
                    }
                    const testRes = await execInSandbox([
                      "python3",
                      "-m",
                      "unittest",
                      "discover",
                      "-v",
                    ]);
                    await bus.publish({
                      topic: "crew.crewmate.code_tested",
                      sourcePrincipal: `crewmate/${spec.role}`,
                      targetScope: child.runId,
                      payload: {
                        files: bundle.files.map((f) => f.path),
                        testExitCode: testRes.exitCode,
                      },
                    });
                    return {
                      output: `Wrote ${bundle.files.map((f) => f.path).join(", ")} (unittest exit=${testRes.exitCode})`,
                      actualCostUsd: reply.actualCostUsd,
                    };
                  }

                  const testRes = await execInSandbox([
                    "python3",
                    "-m",
                    "unittest",
                    "discover",
                    "-v",
                  ]);
                  const reply = await childClient.chat({
                    model: options.model,
                    estimatedMaxCostUsd: Math.min(budgetCapUsd, 0.15),
                    messages: [
                      {
                        role: "user",
                        content: `You are dynamically spawned reviewer "${spec.role}".\nTask: ${spec.task}\nUnittest exit=${testRes.exitCode}:\n${testRes.stderr}\n\nFiles:\n${currentFiles}\nWrite a crisp 3-sentence verification verdict.`,
                      },
                    ],
                  });
                  if (child.allowedTools.includes("wiki.record")) {
                    await childClient.callTool("wiki.record", { summary: reply.content });
                  }
                  return { output: reply.content, actualCostUsd: reply.actualCostUsd };
                },
              ),
            ),
          );

          for (const rec of waveOutputs) {
            priorNotes.push(`[${rec.role}] ${rec.output}`);
          }
        }

        const trajectoryPath = join(baseDir, "trajectory.json");
        writeFileSync(
          trajectoryPath,
          JSON.stringify(
            {
              runId,
              goal: options.goal,
              orchestratorRationale: plan.rationale,
              spawns: kernel.spawnCount(),
              remainingBudgetUsd: Number(kernel.remainingBudgetUsd().toFixed(4)),
              steps: trajectorySteps,
              notes: priorNotes,
            },
            null,
            2,
          ),
          "utf8",
        );

        await bus.publish({
          topic: "inbox.guardrail.paused",
          sourcePrincipal: "crew/engineering",
          targetScope: "user/builder",
          payload: {
            guardrail: "Ask human before git commit/push",
            spawns: kernel.spawnCount(),
            trajectoryPath,
          },
        });
        process.stdout.write(`\n[fleet summary] ${plan.rationale}\n${priorNotes.join("\n")}\n`);
        process.stdout.write(`[trajectory saved] ${trajectoryPath}\n`);
      },
    );
  } finally {
    if (dockerDriver && containerHandle) {
      await dockerDriver.stop(containerHandle);
    }
    await proxy.close();
    rmSync(sockDir, { recursive: true, force: true });
  }
}

function extractJsonObject(raw: string): string {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) {
    throw new Error(`Expected JSON object, received: ${raw.slice(0, 200)}`);
  }
  return raw.slice(start, end + 1);
}
