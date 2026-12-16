export type CapabilityCategory = "observe" | "interact" | "create" | "execute" | "verify";

export type CapabilityReadiness = "ready" | "needs_setup" | "unavailable";

export type CapabilitySideEffect = "read_only" | "workspace_write" | "external_write";

/**
 * Self-describing, composable capability contract.
 * Replaces hardcoded domain playbooks: each connected tool family, sandbox primitive,
 * browser, MCP server, or crew-authored program advertises what it does, its live
 * readiness, its side effects, and how its results can be verified.
 */
export interface CapabilityDescriptor {
  readonly id: string;
  readonly label: string;
  readonly category: CapabilityCategory;
  readonly tools: readonly string[];
  readonly readiness: CapabilityReadiness;
  readonly readinessNote?: string;
  readonly prerequisites?: readonly string[];
  readonly sideEffects: CapabilitySideEffect;
  readonly verifyWith: string;
}

const CATEGORY_ORDER: readonly CapabilityCategory[] = [
  "observe",
  "interact",
  "create",
  "execute",
  "verify",
];

const CATEGORY_HEADING: Readonly<Record<CapabilityCategory, string>> = {
  observe: "Observe (read systems, data, web, knowledge)",
  interact: "Interact (APIs, browser, external tools)",
  create: "Create (programs, files, docs, artifacts)",
  execute: "Execute (sandboxed programs, environments, actions)",
  verify: "Verify (independent read-back, checks, fresh verifier)",
};

/**
 * Renders a compact, domain-agnostic capability & readiness summary for the crew's prompt.
 * Contains zero domain-specific workflow prose: every line comes directly from registered capabilities.
 */
export function formatCapabilityRegistryPrompt(
  capabilities: readonly CapabilityDescriptor[],
): string {
  if (capabilities.length === 0) {
    return "";
  }
  const lines: string[] = [
    "AVAILABLE CAPABILITIES & READINESS (dynamically composed for this crew — select whichever fit each WorkItem; if a capability is missing, build a reusable program under software/ within your permissions or request access):",
  ];
  for (const cat of CATEGORY_ORDER) {
    const group = capabilities.filter((c) => c.category === cat);
    if (group.length === 0) {
      continue;
    }
    lines.push(`- ${CATEGORY_HEADING[cat]}:`);
    for (const cap of group) {
      const statusTag =
        cap.readiness === "ready"
          ? "ready"
          : cap.readiness === "needs_setup"
            ? `needs_setup${cap.readinessNote ? `: ${cap.readinessNote}` : ""}`
            : `unavailable${cap.readinessNote ? `: ${cap.readinessNote}` : ""}`;
      const toolList =
        cap.tools.length > 0
          ? ` [${cap.tools.slice(0, 6).join(", ")}${cap.tools.length > 6 ? ", …" : ""}]`
          : "";
      const prereq =
        cap.prerequisites && cap.prerequisites.length > 0
          ? ` | prereqs: ${cap.prerequisites.join("; ")}`
          : "";
      lines.push(
        `  • ${cap.label}${toolList} (${statusTag}, ${cap.sideEffects})${prereq} — verify: ${cap.verifyWith}`,
      );
    }
  }
  return lines.join("\n");
}
