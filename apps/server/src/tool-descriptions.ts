import type { PersistentAgentNode } from "@horizon/core";
import type { ToolDescription } from "./native-tools.js";

// The prompt-based fallback and native registrations share one catalog of host actions.
export const builtInDescriptions = {
  "sandbox.status":
    "(read) — Inspect sandbox isolation, installed runtimes, and workspace assets | args: {}",
  "sandbox.fs":
    '(read/write workspace) — list, read (startLine/endLine), write, patch, search, or delete files inside /workspace | args: { op: "list"|"read"|"write"|"patch"|"search"|"delete", path?: string, startLine?: number, endLine?: number, content?: string, find?: string, replace?: string, replaceAll?: boolean, query?: string }',
  "sandbox.exec":
    "(read) — Run terminal commands inside /workspace with scrubbed env | args: { command: string, cwd?: string, timeoutSec?: number }",
  "sandbox.browser":
    "(read) — Multi-runtime headless Chromium automation & verification: load URLs, persist auth sessions via `storageStateName`, inspect API/XHR `networkRequests` & `consoleErrors`, run interactive steps, capture PNG | args: { url: string, startCommand?: string, cwd?: string, port?: number, waitMs?: number, screenshotName?: string, captureNetwork?: boolean, storageStateName?: string, headers?: object, viewport?: { width: number, height: number }, steps?: [...] }",
  "sandbox.runCode":
    "(read) — Execute a crew-authored .py/.mjs/.js/.sh program inside /workspace. Python programs can `import horizon_rpc; horizon_rpc.call(...)` and `horizon_rpc.list_tools()` to query connected read-only systems, aggregate data, and emit compact JSON | args: { path: string, args?: string[], input?: object, timeoutSec?: number }",
  "sandbox.repoSync":
    "(read) — Shallow-clone or update a GitHub repo into repos/<repo> using host-side auth | args: { owner: string, repo: string, branch?: string, dir?: string }",
  "sandbox.devEnv":
    '(read/write workspace) — Persistent dev environment & PR preview lifecycle (`inspect`, `bootstrap`, `start`, `status`, `logs`, `stop`, `preview`) | args: { op: "inspect"|"bootstrap"|"start"|"status"|"logs"|"stop"|"preview", repoDir?: string, installBrowser?: boolean, runSeed?: boolean, setupCommand?: string, seedCommand?: string, services?: [...], serviceId?: string, serviceIds?: string[], tailLines?: number, repo?: string, prNumber?: number, branch?: string, previewCommand?: string, previewUrlPattern?: string }',
  "sandbox.worktree":
    '(write workspace) — Create/list/remove isolated git worktrees under worktrees/<name> so parallel branches edit, build, and test concurrently | args: { op: "create"|"remove"|"list", repoDir: string, name?: string, branch?: string, base?: string, linkDirs?: string[] }',
  "web.search":
    "(read) — Search the public internet for docs, API references, and error fixes | args: { query: string, maxResults?: number }",
  "web.fetch":
    "(read) — Fetch clean text from any public http(s) doc or reference URL | args: { url: string, maxChars?: number }",
  "fleet.delegate":
    '(read) — OPTIONAL DELEGATION ENGINE: assign ONE persistent owner (`mode: "coder"`) per deliverable/WorkItem (with `entityKey` + `resumeOwner: true` to resume the SAME owner on follow-ups or verification failures instead of spawning step-by-step micro-agents), or spawn parallel workers ONLY for genuinely independent deliverables or a fresh-context independent `mode: "verify"` review. Pre-dispatch validation rejects assignments requiring tools unavailable for the chosen mode. Modes: "coder" (persistent end-to-end deliverable owner with full workspace/repoSync/program tools), "verify" (independent incremental verifier returning pass/fail), "read_only" (targeted parallel research), "manager" (OPTIONAL coordinator ONLY for multiple independent parallel deliverables) | args: { specialists: [{ role?: string, mode?: "coder"|"verify"|"read_only"|"manager", tier?: "lead"|"specialist"|"fast", entityKey?: string, resumeOwner?: boolean, requiredTools?: string[], changedScopes?: string[], task: string, maxSteps?: number }], async?: boolean }',
  "fleet.await":
    '(read) — Collect background workers launched with `async: true`. `mode: "any"` (default) returns immediately as soon as the next worker finishes so you can act on it while others keep running; `mode: "all"` waits for all active workers | args: { mode?: "any"|"all", workerIds?: string[] }',
  "fleet.extendTurns":
    "(read) — Adaptively extend this cycle's turn budget (up to +8 steps per extension, max 2 extensions, ceiling 30 steps) when actively closing out unmet goal work or waiting on finishing workers (gated by live daily budget & real tool progress) | args: { extraSteps: number, reason: string }",
  "wiki.list": "(read) — List readable Org LLM Wiki playbooks and memory files | args: {}",
  "wiki.search":
    "(read) — Hybrid BM25 + semantic search across the Company LLM Wiki | args: { query: string }",
  "wiki.read":
    "(read) — Read a Markdown page plus its [[wikilinks]] and backlinks | args: { path: string }",
  "wiki.write":
    '(write) — Create/update a dense Markdown page directly in the Company LLM Wiki (include ## Summary, ## Key Facts, ## Invariants & Gotchas, ## Sources, and [[wikilinks]]) | args: { path: string, title: string, body: string, scope?: "org"|"team", reason?: string }',
  "wiki.ingest":
    '(write) — Archive a raw discovery and have the Wiki Librarian hybrid-match and merge it into the right namespace/pages | args: { title: string, content: string, source?: string, namespaceHint?: "company"|"repos"|"systems"|"customers"|"decisions"|"playbooks" }',
  "work.list":
    '(read) — Read the authoritative durable Work Queue (`BACKLOG.json`). Work items survive across sessions; each session advances the highest-value item | args: { status?: "discovered"|"investigating"|"ready"|"executing"|"verifying"|"delivered"|"measuring"|"completed"|"blocked"|"waiting"|"rejected"|"already_covered" }',
  "work.upsert":
    '(write workspace) - Create/update an authoritative durable WorkItem (runtime enforces anti-reopen on closed items unless `newEvidence` or `newHypothesis` is provided, and enforces live verification + live delivery receipts before `delivered`/`completed`). Set `waitTriggers` when marking a task `waiting` or `blocked` so only this task wakes on matching events or relative schedule delays | args: { id?, title, objective?, status, priority?, hypothesis?, observedBehavior?, existingPriorArt?, evidence?, unresolvedQuestions?, successCriteria?, blocker?, waitingOn?, waitTriggers?: [{ kind: "event", source, topic, entityKey?, filter?, debounceSec? } | { kind: "schedule", after | every | (cron, tz) }], nextAction?, decision?, decisionReason?, reopenRequires?, estimatedImpact?, entityKey?, newEvidence?, newHypothesis? }',
  "work.recordAttempt":
    '(write workspace) — Log what this session tried on a WorkItem so future sessions never repeat failed approaches | args: { id, summary, outcome: "succeeded"|"failed"|"inconclusive", actor? }',
  "work.recordDelivery":
    "(write workspace) — Record an external live delivery receipt on a WorkItem (rejected during replay/simulation; live execution only; marks item `delivered` when verification gate is satisfied unless `markDelivered: false`) | args: { id, kind, target?, summary, url?, confirmedBy?, markDelivered? }",
  "work.recordOutcome":
    "(write workspace) — Record measured real-world outcome, delivery URL, or human feedback on a WorkItem | args: { id, status?, prUrl?, measuredOutcome?, humanFeedback? }",
  "work.getEvidence":
    "(read) — Inspect recorded execution/check receipts, persistent owner state, and incremental verification freshness for an entity/WorkItem (REUSE passing receipts at unchanged revisions instead of re-running commands) | args: { entityKey?: string, workItemId?: string, changedScopes?: string[] }",
  "crew.updatePlan": "(write workspace) — Update persistent PLAN.md | args: { plan: string }",
  "crew.updateMemory":
    '(write workspace) — Save/append persistent MEMORY.md scratchpad | args: { content: string, mode?: "replace" | "append" }',
  "agent.updateMemory":
    '(write workspace) — Save/append durable craft lessons into YOUR persistent agent memory (`memory/agents/<id>.md`) so you retain patterns, pitfalls, and working methods across runs | args: { content: string, mode?: "replace" | "append" }',
  "workspace.listFiles": "(read) — List files in your persistent crew workspace | args: {}",
  "workspace.readFile": "(read) — Read a file from your crew workspace | args: { path: string }",
  "workspace.writeFile":
    "(write workspace) — Write workspace notes/drafts/reports to their requested relative path (e.g. notes/, drafts/, reports/), OR explicitly promote reusable harness files under software/, scripts/, agents/, routines/, evals/, or skills/ | args: { path: string, content: string, summary?: string }",
  "program.register":
    '(write workspace) - Promote an audited software/*.py or scripts/*.py program into an independently executable $0-LLM FleetProgram pinned by SHA-256 versionHash and allowed tools; inside Python, `res = horizon_rpc.call(tool, args)` returns `{"ok": True, "result": <tool output>}` (read `data = res.get("result", res)`) and programs emit JSON `{ status: "complete" | "needs_judgment", summary, workItem? }` | args: { path, description?, triggers: [{ kind: "schedule", after | every | (cron, tz), window?, missedPolicy?, until?, maxRuns? } | { kind: "event", source, topic, entityKey?, filter?, debounceSec? }], pinnedAllowedTools?: string[], inputsSchema?: string, outputsSchema?: string }',
} as const;

const repoTools = new Set(["sandbox.repoSync", "sandbox.devEnv", "sandbox.worktree"]);

export function hasToolRuntime(name: string, hasSandbox: boolean, hasRepoTools = true): boolean {
  return !name.startsWith("sandbox.") || (hasSandbox && (hasRepoTools || !repoTools.has(name)));
}

export function builtInToolCatalog(hasSandbox: boolean, hasRepoTools: boolean): ToolDescription[] {
  return Object.entries(builtInDescriptions)
    .filter(([name]) => hasToolRuntime(name, hasSandbox, hasRepoTools))
    .map(([name, description]) => ({ name, description }));
}

export function formatToolLine({ name, description }: ToolDescription): string {
  return `- ${name} ${description}`;
}

export function passesRosterAllowlist(tool: string, agent?: PersistentAgentNode): boolean {
  return (
    !agent?.allowedTools.length ||
    tool === "work.list" ||
    tool === "work.getEvidence" ||
    tool === "agent.updateMemory" ||
    tool === "fleet.extendTurns" ||
    agent.allowedTools.includes(tool)
  );
}
