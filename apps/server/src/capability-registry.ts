import type { CapabilityDescriptor, Crew } from "@horizon/core";

export interface ExternalCapabilityToolSummary {
  readonly name: string;
  readonly effect: "read" | "write";
  readonly description?: string | undefined;
}

export interface CrewCapabilityRegistryInput {
  readonly crew: Crew;
  readonly hasSandbox: boolean;
  readonly workspaceFiles: readonly string[];
  readonly externalTools: readonly ExternalCapabilityToolSummary[];
}

export interface CrewCapabilitySnapshot {
  readonly capabilities: readonly CapabilityDescriptor[];
  /** True only when git/repo/dev-env tools should be mounted into the sandbox tool list. */
  readonly hasRepoTools: boolean;
}

function namespaceOf(toolName: string): string {
  const dot = toolName.indexOf(".");
  return dot > 0 ? toolName.slice(0, dot) : toolName;
}

function titleCaseNamespace(ns: string): string {
  if (ns === "github") {
    return "GitHub";
  }
  if (ns === "gmail") {
    return "Gmail";
  }
  if (ns === "gcal") {
    return "Google Calendar";
  }
  if (ns === "posthog") {
    return "PostHog";
  }
  if (ns === "mcp") {
    return "MCP Tools";
  }
  return ns.charAt(0).toUpperCase() + ns.slice(1);
}

/**
 * Dynamically composes a crew's live CapabilityDescriptors strictly from structured
 * runtime state (connected external tools, sandbox availability, devEnvironment config,
 * cloned workspace repos, and crew-authored programs). Zero hardcoded domain playbooks
 * and zero natural-language keyword heuristics.
 */
export function buildCrewCapabilityRegistry(
  input: CrewCapabilityRegistryInput,
): CrewCapabilitySnapshot {
  const { crew, hasSandbox, workspaceFiles, externalTools } = input;
  const capabilities: CapabilityDescriptor[] = [];

  const hasDevEnv = Boolean(
    crew.devEnvironment?.repoDir ||
      crew.devEnvironment?.setupCommand ||
      crew.devEnvironment?.testCommand ||
      crew.devEnvironment?.previewCommand ||
      (crew.devEnvironment?.services && crew.devEnvironment.services.length > 0),
  );
  const connectors = [...crew.access.serviceConnectors, ...crew.access.personalConnectors].map(
    (c) => c.trim().toLowerCase(),
  );
  const hasGitHub =
    connectors.includes("github") || externalTools.some((t) => t.name.startsWith("github."));
  const hasClonedRepo = workspaceFiles.some((f) => f.startsWith("repos/"));
  const hasRepoTools = hasDevEnv || hasGitHub || hasClonedRepo;

  // 1. Group external connector & MCP tools dynamically by namespace and read/write effect.
  const byNamespace = new Map<string, { reads: string[]; writes: string[] }>();
  for (const tool of externalTools) {
    const ns = namespaceOf(tool.name);
    const bucket = byNamespace.get(ns) ?? { reads: [], writes: [] };
    if (tool.effect === "write") {
      bucket.writes.push(tool.name);
    } else {
      bucket.reads.push(tool.name);
    }
    byNamespace.set(ns, bucket);
  }

  for (const [ns, bucket] of byNamespace.entries()) {
    const label = titleCaseNamespace(ns);
    if (bucket.reads.length > 0) {
      capabilities.push({
        id: `ext.${ns}.read`,
        label: `${label} (read)`,
        category: "observe",
        tools: bucket.reads,
        readiness: "ready",
        sideEffects: "read_only",
        verifyWith: `Re-read live ${label} records or cross-check against primary source IDs`,
      });
    }
    if (bucket.writes.length > 0) {
      const prereqs =
        ns === "github"
          ? [
              "Sandbox has zero git/API tokens; sync via sandbox.repoSync and submit remote changes through host proxy tools",
            ]
          : ["All external writes pass the host Action Firewall and respect crew guardrails"];
      capabilities.push({
        id: `ext.${ns}.write`,
        label: `${label} (actions)`,
        category: "interact",
        tools: bucket.writes,
        readiness: "ready",
        prerequisites: prereqs,
        sideEffects: "external_write",
        verifyWith:
          bucket.reads.length > 0
            ? `Read back live state via ${bucket.reads[0]} and record receipt with work.recordDelivery`
            : "Confirm external receipt ID/URL from tool response and record with work.recordDelivery",
      });
    }
  }

  // 2. Universal knowledge & public web observation
  capabilities.push({
    id: "builtin.wiki",
    label: "Org Knowledge Wiki",
    category: "observe",
    tools: ["wiki.list", "wiki.search", "wiki.read", "wiki.write", "wiki.ingest"],
    readiness: "ready",
    sideEffects: "workspace_write",
    verifyWith: "Confirm cited source paths/URLs and cross-links via wiki.read",
  });
  capabilities.push({
    id: "builtin.web",
    label: "Public Web Research",
    category: "observe",
    tools: ["web.search", "web.fetch"],
    readiness: "ready",
    sideEffects: "read_only",
    verifyWith: "Inspect primary source URL content directly via web.fetch",
  });

  // 3. Sandbox workspace, Code-Mode programs, browser, and optional repo/devEnv primitives
  if (hasSandbox) {
    capabilities.push({
      id: "sandbox.workspace",
      label: "Crew Workspace & Programs",
      category: "create",
      tools: ["sandbox.fs", "workspace.writeFile", "workspace.readFile"],
      readiness: "ready",
      prerequisites: [
        "Store reusable autonomous software under software/ or scripts/, specialist blueprints under agents/",
      ],
      sideEffects: "workspace_write",
      verifyWith: "Execute authored program via sandbox.runCode against real/representative inputs",
    });

    const authoredPrograms = (crew.fleet?.scripts ?? []).map((s) => s.path);
    capabilities.push({
      id: "sandbox.execute",
      label:
        authoredPrograms.length > 0
          ? `Sandboxed Execution (${authoredPrograms.length} crew program${authoredPrograms.length === 1 ? "" : "s"})`
          : "Sandboxed Program Execution (Code-Mode)",
      category: "execute",
      tools: ["sandbox.runCode", "sandbox.exec", "sandbox.status"],
      readiness: "ready",
      prerequisites: [
        "Scrubbed env with zero raw credentials; Python programs access host connectors via `import horizon_rpc`",
      ],
      sideEffects: "workspace_write",
      verifyWith: "Inspect exitCode === 0, structured JSON output, and deterministic tests",
    });

    capabilities.push({
      id: "sandbox.browser",
      label: "Headless Browser Automation",
      category: "interact",
      tools: ["sandbox.browser"],
      readiness: "ready",
      sideEffects: "read_only",
      verifyWith: "Inspect rendered DOM, networkRequests, consoleErrors, and captured screenshots",
    });

    if (hasRepoTools) {
      capabilities.push({
        id: "sandbox.repo",
        label: "Repository & Dev Environment Isolation",
        category: "execute",
        tools: ["sandbox.repoSync", "sandbox.worktree", "sandbox.devEnv"],
        readiness: hasClonedRepo || hasDevEnv ? "ready" : "needs_setup",
        ...(hasClonedRepo || hasDevEnv
          ? {}
          : {
              readinessNote:
                "Sync target repo with sandbox.repoSync or inspect with sandbox.devEnv",
            }),
        prerequisites: [
          "Isolate parallel edits in sandbox.worktree; never run credentialed git push/pull in sandbox.exec",
        ],
        sideEffects: "workspace_write",
        verifyWith:
          "Run tests, inspect service logs/preview via sandbox.devEnv, and confirm clean diff",
      });
    }
  }

  // 4. Independent Verification capability (always available across every domain)
  capabilities.push({
    id: "fleet.verify",
    label: "Independent Fresh-Context Verifier",
    category: "verify",
    tools: ["fleet.delegate(mode=verify)", "work.recordDelivery", "work.recordOutcome"],
    readiness: "ready",
    prerequisites: [
      "Bind entityKey to the WorkItem ID so passing live verdicts auto-record on the WorkItem",
    ],
    sideEffects: "read_only",
    verifyWith: "Live provenance verdict === pass from an isolated verifier before live delivery",
  });

  return { capabilities, hasRepoTools };
}
