import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { GlobalEventBus } from "@horizon/bus";
import { type Crew, type HorizonWorkbenchState, crewStatus } from "@horizon/core";
import type { RuntimeStore } from "@horizon/runtime";
import type { InboundCrewTrigger } from "./crew-runner.js";
import type { CrewDaemon } from "./daemon.js";
import type { EncryptedHostVault } from "./vault.js";

const LIVE_WEBHOOK_SUPPRESS_MS = 10 * 60 * 1_000;
const NON_REPO_PREFIXES = new Set([
  "crew",
  "apps",
  "packages",
  "docs",
  "worktrees",
  "repos",
  "scripts",
  "agents",
  "skills",
  "routines",
  "evals",
  "software",
  "playbooks",
  "entities",
  "raw",
  "http",
  "https",
  "api",
  "usr",
  "tmp",
  "var",
  "etc",
]);

export interface EventPollerOptions {
  readonly dataDir: string;
  readonly store: RuntimeStore;
  readonly bus: GlobalEventBus;
  readonly daemon: CrewDaemon;
  readonly secretVault: EncryptedHostVault;
  readonly getState: () => HorizonWorkbenchState;
  readonly fetchImpl?: typeof fetch;
  readonly nowMs?: () => number;
  readonly pollIntervalMs?: number;
  readonly allowLiveCli?: boolean;
  readonly extraRepos?: readonly string[];
}

export interface EventPollerStatus {
  readonly running: boolean;
  readonly intervalMs: number;
  readonly lastPollAtMs: number | null;
  readonly trackedRepos: readonly string[];
  readonly liveWebhookRepos: readonly string[];
}

export interface PollCycleResult {
  readonly polledRepos: readonly string[];
  readonly newEvents: number;
  readonly notModified: number;
}

export interface ConnectorEventPoller {
  start(): void;
  stop(): void;
  pollOnce(): Promise<PollCycleResult>;
  markWebhookReceived(repo: string): void;
  status(): EventPollerStatus;
}

// Ignore unsupported event types (null). A malformed supported event
// (undefined) must leave the page retryable.
function normalizeGitHubEvent(
  repo: string,
  raw: Record<string, unknown>,
):
  | {
      readonly event: string;
      readonly action?: string;
      readonly actor: string;
      readonly entityKey: string;
      readonly feedbackText?: string;
    }
  | null
  | undefined {
  const type = typeof raw.type === "string" ? raw.type : "";
  const actor =
    typeof (raw.actor as Record<string, unknown> | undefined)?.login === "string"
      ? String((raw.actor as Record<string, unknown>).login)
      : "github";
  const payload =
    raw.payload && typeof raw.payload === "object" && !Array.isArray(raw.payload)
      ? (raw.payload as Record<string, unknown>)
      : {};

  if (type === "PullRequestEvent") {
    const pr = payload.pull_request as Record<string, unknown> | undefined;
    const num = typeof pr?.number === "number" ? pr.number : payload.number;
    const rawAction = typeof payload.action === "string" ? payload.action : "updated";
    const action = rawAction === "closed" && pr?.merged === true ? "merged" : rawAction;
    const title = typeof pr?.title === "string" ? pr.title : undefined;
    if (typeof num !== "number") {
      return undefined;
    }
    return {
      event: "pull_request",
      action,
      actor,
      entityKey: `pr/${repo}/${num}`,
      ...(title ? { feedbackText: `PR #${num} ${action}: ${title}` } : {}),
    };
  }

  if (type === "PullRequestReviewEvent" || type === "PullRequestReviewCommentEvent") {
    const pr = payload.pull_request as Record<string, unknown> | undefined;
    const num = typeof pr?.number === "number" ? pr.number : undefined;
    if (typeof num !== "number") {
      return undefined;
    }
    const body =
      typeof (payload.review as Record<string, unknown> | undefined)?.body === "string"
        ? String((payload.review as Record<string, unknown>).body).trim()
        : typeof (payload.comment as Record<string, unknown> | undefined)?.body === "string"
          ? String((payload.comment as Record<string, unknown>).body).trim()
          : undefined;
    const reviewState =
      typeof (payload.review as Record<string, unknown> | undefined)?.state === "string"
        ? String((payload.review as Record<string, unknown>).state)
        : undefined;
    return {
      event:
        type === "PullRequestReviewEvent" ? "pull_request_review" : "pull_request_review_comment",
      action: reviewState ?? (typeof payload.action === "string" ? payload.action : "submitted"),
      actor,
      entityKey: `pr/${repo}/${num}`,
      ...(body ? { feedbackText: body } : {}),
    };
  }

  if (type === "IssueCommentEvent") {
    const issue = payload.issue as Record<string, unknown> | undefined;
    const num = typeof issue?.number === "number" ? issue.number : undefined;
    if (typeof num !== "number") {
      return undefined;
    }
    const isPr = Boolean(issue?.pull_request);
    const body =
      typeof (payload.comment as Record<string, unknown> | undefined)?.body === "string"
        ? String((payload.comment as Record<string, unknown>).body).trim()
        : undefined;
    return {
      event: "issue_comment",
      action: typeof payload.action === "string" ? payload.action : "created",
      actor,
      entityKey: `${isPr ? "pr" : "issue"}/${repo}/${num}`,
      ...(body ? { feedbackText: body } : {}),
    };
  }

  if (type === "IssuesEvent") {
    const issue = payload.issue as Record<string, unknown> | undefined;
    const num = typeof issue?.number === "number" ? issue.number : undefined;
    if (typeof num !== "number") {
      return undefined;
    }
    const title = typeof issue?.title === "string" ? issue.title : undefined;
    return {
      event: "issues",
      action: typeof payload.action === "string" ? payload.action : "updated",
      actor,
      entityKey: `issue/${repo}/${num}`,
      ...(title ? { feedbackText: title } : {}),
    };
  }

  if (type === "PushEvent") {
    const ref = typeof payload.ref === "string" ? payload.ref : "";
    const branch = ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref || "main";
    const head = typeof payload.head === "string" ? payload.head.slice(0, 7) : "";
    return {
      event: "push",
      action: "pushed",
      actor,
      entityKey: `branch/${repo}/${branch}`,
      ...(head ? { feedbackText: `Pushed ${head} to ${branch}` } : {}),
    };
  }

  return null;
}

function discoverGitHubRepos(
  dataDir: string,
  crews: readonly Crew[],
  extraRepos: readonly string[],
): string[] {
  const repos = new Set<string>();
  const addCandidate = (raw: string) => {
    const cleaned = raw.trim().replace(/\.git$/, "");
    const parts = cleaned.split("/");
    if (parts.length !== 2) {
      return;
    }
    const [owner = "", name = ""] = parts;
    if (
      !owner ||
      !name ||
      NON_REPO_PREFIXES.has(owner.toLowerCase()) ||
      !/^[A-Za-z0-9_.-]+$/.test(owner) ||
      !/^[A-Za-z0-9_.-]+$/.test(name) ||
      name.includes(".")
    ) {
      return;
    }
    repos.add(`${owner}/${name}`);
  };

  for (const r of extraRepos) {
    addCandidate(r);
  }
  if (process.env.HORIZON_GITHUB_REPOS?.trim()) {
    for (const r of process.env.HORIZON_GITHUB_REPOS.split(",")) {
      addCandidate(r);
    }
  }

  // 1. Discover repos cloned inside active crew workspaces (.git/config origin URLs).
  const crewsRoot = join(dataDir, "crews");
  if (existsSync(crewsRoot)) {
    for (const crewDir of readdirSync(crewsRoot)) {
      const reposDir = join(crewsRoot, crewDir, "repos");
      if (!existsSync(reposDir)) {
        continue;
      }
      for (const repoFolder of readdirSync(reposDir)) {
        const cfgPath = join(reposDir, repoFolder, ".git", "config");
        if (!existsSync(cfgPath)) {
          continue;
        }
        try {
          const text = readFileSync(cfgPath, "utf8");
          const match = text.match(
            /github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\s/i,
          );
          if (match?.[1]) {
            addCandidate(match[1]);
          }
        } catch {
          // Ignore unreadable git config.
        }
      }
    }
  }

  // 2. Discover owner/repo references from active crews' goals and guardrails.
  const activeCrews = crews.filter((c) => crewStatus(c) !== "paused");
  for (const crew of activeCrews) {
    const text = [crew.goal?.headline ?? "", crew.summary, ...(crew.guardrails ?? [])].join(" ");
    for (const match of text.matchAll(/\b([A-Za-z0-9_-]{2,39}\/[A-Za-z0-9_-]{2,80})\b/g)) {
      if (match[1]) {
        addCandidate(match[1]);
      }
    }
  }

  return [...repos].slice(0, 10);
}

function matchGitHubCrews(state: HorizonWorkbenchState): readonly Crew[] {
  return state.crews.filter((crew) => {
    if (crewStatus(crew) === "paused") {
      return false;
    }
    const connectors = [...crew.access.serviceConnectors, ...crew.access.personalConnectors].map(
      (s) => s.trim().toLowerCase(),
    );
    if (connectors.includes("github")) {
      return true;
    }
    return crew.access.surfaces.some((s) => s.trim().toLowerCase() === "github");
  });
}

/**
 * Local-first $0-LLM Connector Event Poller.
 * Uses HTTP If-None-Match ETags against GitHub repo events so localhost / desktop installs
 * receive PR merges, review comments, and pushes on the Global Event Bus without requiring
 * an inbound tunnel — and automatically steps aside whenever live push webhooks arrive.
 */
export function createConnectorEventPoller(options: EventPollerOptions): ConnectorEventPoller {
  const fetchImpl = options.fetchImpl ?? fetch;
  const nowMs = options.nowMs ?? (() => Date.now());
  const intervalMs = Math.max(5_000, options.pollIntervalMs ?? 60_000);
  const extraRepos = options.extraRepos ?? [];

  const liveWebhookAt = new Map<string, number>();

  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let polling = false;
  let lastPollAtMs: number | null = null;
  let lastTrackedRepos: string[] = [];

  async function pollOnce(): Promise<PollCycleResult> {
    if (polling) {
      return { polledRepos: [], newEvents: 0, notModified: 0 };
    }
    polling = true;
    try {
      const ghToken = options.secretVault.getNamed("github");
      const state = options.getState();
      const repos = discoverGitHubRepos(options.dataDir, state.crews, extraRepos);
      lastTrackedRepos = repos;
      lastPollAtMs = nowMs();

      if (!ghToken || repos.length === 0) {
        return { polledRepos: [], newEvents: 0, notModified: 0 };
      }

      const polledRepos: string[] = [];
      let newEvents = 0;
      let notModified = 0;

      // A new credential may see a different event stream. Never store the token.
      const account = createHash("sha256").update(ghToken).digest("hex");
      reposLoop: for (const repo of repos) {
        const lastLive = liveWebhookAt.get(repo.toLowerCase());
        if (lastLive !== undefined && nowMs() - lastLive < LIVE_WEBHOOK_SUPPRESS_MS) {
          continue;
        }
        polledRepos.push(repo);
        const headers: Record<string, string> = {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${ghToken}`,
          "user-agent": "horizon-control-plane",
        };
        const key = `${account}/${repo.toLowerCase()}`;
        const previous = options.store.getStep("github-events", key).value as
          | { id: string | null; etag: string | null }
          | undefined;

        const fresh = new Map<string, ReturnType<typeof normalizeGitHubEvent>>();
        let etag: string | null = null;
        let newest = previous?.id ?? null;
        for (let page = 1; ; page++) {
          const res = await fetchImpl(
            `https://api.github.com/repos/${repo}/events?per_page=100&page=${page}`,
            {
              headers:
                page === 1 && previous?.etag
                  ? { ...headers, "if-none-match": previous.etag }
                  : headers,
              signal: AbortSignal.timeout(10_000),
            },
          ).catch(() => null);
          if (!res?.ok) {
            if (page === 1 && res?.status === 304) notModified += 1;
            continue reposLoop;
          }
          const items: unknown = await res.json().catch(() => null);
          if (
            !Array.isArray(items) ||
            items.some((e) => typeof e?.id !== "string" || !e.id || typeof e.type !== "string")
          )
            continue reposLoop;
          if (page === 1) {
            etag = res.headers.get("etag");
            newest = items[0]?.id ?? newest;
          }
          // A valid empty feed establishes a baseline too. The next event is new.
          const prior = items.findIndex((e) => e.id === previous?.id);
          const before = fresh.size;
          for (const item of prior === -1 ? items : items.slice(0, prior)) {
            const normalized = normalizeGitHubEvent(repo, item);
            if (normalized === undefined) continue reposLoop;
            if (previous) fresh.set(item.id, normalized);
          }
          if (!previous) break;
          if (prior === -1 && items.length && fresh.size === before) continue reposLoop;
          if (prior !== -1 || !items.length || !res.headers.get("link")?.includes('rel="next"'))
            break;
        }

        // Emit oldest -> newest so timeline order stays monotonic.
        const matchedCrews = matchGitHubCrews(options.getState());
        for (const norm of [...fresh.values()].reverse()) {
          if (!norm) {
            continue;
          }
          newEvents += 1;
          await options.bus.publish({
            topic: "webhook.github",
            sourcePrincipal: `poller/github/${norm.actor}`,
            targetScope: norm.entityKey,
            payload: {
              event: norm.event,
              repository: repo,
              via: "etag_poller",
              ...(norm.action ? { action: norm.action } : {}),
              entityKey: norm.entityKey,
              ...(norm.feedbackText ? { feedbackText: norm.feedbackText } : {}),
            },
          });

          const trigger: InboundCrewTrigger = {
            triggerKind: "webhook",
            actor: norm.actor,
            topic: `webhook.github.${norm.event}`,
            payload: {
              event: norm.event,
              repository: repo,
              via: "etag_poller",
              ...(norm.action ? { action: norm.action } : {}),
            },
            entityKey: norm.entityKey,
            ...(norm.feedbackText ? { feedbackText: norm.feedbackText } : {}),
          };
          if (options.allowLiveCli) {
            for (const crew of matchedCrews) {
              void options.daemon.tickCrew(crew.id, trigger);
            }
          } else {
            await Promise.all(
              matchedCrews.map((crew) => options.daemon.tickCrew(crew.id, trigger)),
            );
          }
        }
        // Commit the validator and position together, only after delivering valid pages.
        if (!previous || newest !== previous.id || etag !== previous.etag)
          options.store.saveStep("github-events", key, { id: newest, etag });
      }

      return { polledRepos, newEvents, notModified };
    } finally {
      polling = false;
    }
  }

  return {
    start() {
      if (running) {
        return;
      }
      running = true;
      void pollOnce().catch(() => undefined);
      timer = setInterval(() => {
        void pollOnce().catch(() => undefined);
      }, intervalMs);
      timer.unref();
    },

    stop() {
      running = false;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    },

    pollOnce,

    markWebhookReceived(repo: string) {
      if (repo.trim()) {
        liveWebhookAt.set(repo.trim().toLowerCase(), nowMs());
      }
    },

    status(): EventPollerStatus {
      const now = nowMs();
      const liveWebhookRepos = [...liveWebhookAt.entries()]
        .filter(([, ts]) => now - ts < LIVE_WEBHOOK_SUPPRESS_MS)
        .map(([repo]) => repo);
      return {
        running,
        intervalMs,
        lastPollAtMs,
        trackedRepos: lastTrackedRepos,
        liveWebhookRepos,
      };
    },
  };
}
