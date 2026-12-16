import type { Crew } from "@horizon/core";

export interface CrewCapabilityProfile {
  /** True only when the crew has structured code/repository capabilities (GitHub, cloned repos, or devEnvironment). */
  readonly hasCodeCapabilities: boolean;
  readonly hasSandbox: boolean;
  readonly hasExternalConnectors: boolean;
}

/**
 * Derives a crew's active capability profile strictly from typed structured state
 * (devEnvironment config, connected connectors/surfaces, registered external tools, and
 * cloned workspace repos) — zero natural-language keyword or regex heuristics.
 */
export function detectCrewCapabilityProfile(input: {
  readonly crew: Crew;
  readonly hasSandbox: boolean;
  readonly workspaceFiles: readonly string[];
  readonly externalToolNames: readonly string[];
}): CrewCapabilityProfile {
  const { crew, hasSandbox, workspaceFiles, externalToolNames } = input;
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
  const surfaces = crew.access.surfaces.map((s) => s.trim().toLowerCase());
  const hasGitHub =
    connectors.includes("github") ||
    surfaces.includes("github") ||
    externalToolNames.some((t) => t.startsWith("github."));
  const hasClonedRepo = workspaceFiles.some((f) => f.startsWith("repos/"));

  return {
    hasCodeCapabilities: hasDevEnv || hasGitHub || hasClonedRepo,
    hasSandbox,
    hasExternalConnectors: externalToolNames.length > 0,
  };
}

/**
 * Optional, composable capability playbooks loaded ONLY when the crew actually possesses
 * the corresponding structured capabilities — keeping the core orchestrator 100% domain-agnostic.
 */
export function buildComposableCapabilityPlaybooks(
  profile: CrewCapabilityProfile,
): readonly string[] {
  const playbooks: string[] = [];

  if (profile.hasCodeCapabilities) {
    playbooks.push(
      [
        "OPTIONAL PLAYBOOK — SOFTWARE ENGINEERING & REPOSITORY CAPABILITIES (active because this crew has code/repo tools):",
        "- Reproduce in Live Dev Env: Use `sandbox.devEnv` (`inspect` -> `bootstrap` with `installBrowser: true` / synthetic seed -> `start`) to run real frontend, API, and background worker services persistently across turns, and reproduce issues via `sandbox.browser` or tests.",
        '- Implement in Isolated Worktree: Delegate scoped code changes to `mode: "coder"` workers inside `sandbox.worktree` so parallel branches edit, build, and test concurrently without colliding. When `main` advances, rebase the worktree onto latest `main`, re-verify, and push idempotently to the same branch.',
        '- Independently Verify Code Changes: Spawn a fresh-context `mode: "verify"` worker (with `entityKey` matching the work item ID) that runs tests, exercises real UI/API flows via `sandbox.browser` (`storageStateName` for login persistence, checking `consoleErrors` and `networkRequests`), inspects service logs, and checks PR preview environments via `sandbox.devEnv({ op: "preview" })` when available.',
        "- Ship & Monitor PRs: Open/update PRs with verified evidence and monitor CI/review/merge outcomes until confirmed.",
      ].join("\n"),
    );
  }

  return playbooks;
}
