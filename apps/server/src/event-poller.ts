import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { GlobalEventBus } from "@horizon/bus";
import { type Crew, type HorizonWorkbenchState, crewStatus } from "@horizon/core";
import type { InboundCrewTrigger } from "./crew-runner.js";
import { crewSlug } from "./daemon-helpers.js";
import type { CrewDaemon } from "./daemon.js";
import { resolveScopedConnectorSecret } from "./runner-connectors.js";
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

function normalizeGitHubEvent(
  repo: string,
  raw: Record<string, unknown>,
): {
  readonly event: string;
  readonly action?: string;
  readonly actor: string;
  readonly entityKey: string;
  readonly feedbackText?: string;
} | null {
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
      return null;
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
      return null;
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
      return null;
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
      return null;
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

function normalizeRepoCandidate(raw: string): string | null {
  const cleaned = raw.trim().replace(/\.git$/, "");
  const parts = cleaned.split("/");
  if (parts.length !== 2) {
    return null;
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
    return null;
  }
  return `${owner}/${name}`;
}

function discoverGitHubReposForCrew(dataDir: string, crew: Crew): string[] {
  const repos = new Set<string>();
  const addCandidate = (raw: string) => {
    const norm = normalizeRepoCandidate(raw);
    if (norm) {
      repos.add(norm);
    }
  };

  // 1. Discover repos cloned inside this crew's workspace (.git/config origin URLs).
  const reposDir = join(dataDir, "crews", crewSlug(crew.id), "repos");
  if (existsSync(reposDir)) {
    for (const repoFolder of readdirSync(reposDir)) {
      const cfgPath = join(reposDir, repoFolder, ".git", "config");
      if (!existsSync(cfgPath)) {
        continue;
      }
      try {
        const text = readFileSync(cfgPath, "utf8");
        const match = text.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\s/i);
        if (match?.[1]) {
          addCandidate(match[1]);
        }
      } catch {
        // Ignore unreadable git config.
      }
    }
  }

  // 2. Discover owner/repo references from this crew's goal and guardrails.
  const text = [crew.goal?.headline ?? "", crew.summary, ...(crew.guardrails ?? [])].join(" ");
  for (const match of text.matchAll(/\b([A-Za-z0-9_-]{2,39}\/[A-Za-z0-9_-]{2,80})\b/g)) {
    if (match[1]) {
      addCandidate(match[1]);
    }
  }

  return [...repos];
}

function isGitHubCrew(crew: Crew): boolean {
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

  const etags = new Map<string, string>();
  const lastEventIds = new Map<string, string>();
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
      const state = options.getState();
      const extraCandidates = [
        ...extraRepos,
        ...(process.env.HORIZON_GITHUB_REPOS?.trim()
          ? process.env.HORIZON_GITHUB_REPOS.split(",")
          : []),
      ]
        .map(normalizeRepoCandidate)
        .filter((r): r is string => Boolean(r));

      // Group active crews by ownerId and resolve ONLY that owner's personal GitHub token.
      const targetsByOwner = new Map<
        string,
        { readonly token: string; readonly repos: Set<string> }
      >();
      for (const crew of state.crews) {
        if (crewStatus(crew) === "paused") {
          continue;
        }
        const ownerId = crew.ownerId?.trim();
        if (!ownerId) {
          continue;
        }
        const ghToken = resolveScopedConnectorSecret(options.secretVault, "github", ownerId);
        if (!ghToken) {
          continue;
        }
        const entry = targetsByOwner.get(ownerId) ?? { token: ghToken, repos: new Set<string>() };
        for (const repo of discoverGitHubReposForCrew(options.dataDir, crew)) {
          entry.repos.add(repo);
        }
        if (isGitHubCrew(crew)) {
          for (const extra of extraCandidates) {
            entry.repos.add(extra);
          }
        }
        if (entry.repos.size > 0) {
          targetsByOwner.set(ownerId, entry);
        }
      }

      const trackedSet = new Set<string>();
      for (const { repos } of targetsByOwner.values()) {
        for (const repo of [...repos].slice(0, 10)) {
          trackedSet.add(repo);
        }
      }
      lastTrackedRepos = [...trackedSet].slice(0, 10);
      lastPollAtMs = nowMs();

      if (targetsByOwner.size === 0) {
        return { polledRepos: [], newEvents: 0, notModified: 0 };
      }

      const polledRepos: string[] = [];
      let newEvents = 0;
      let notModified = 0;

      for (const [ownerId, { token: ghToken, repos }] of targetsByOwner.entries()) {
        for (const repo of [...repos].slice(0, 10)) {
          const lastLive = liveWebhookAt.get(repo.toLowerCase());
          if (lastLive !== undefined && nowMs() - lastLive < LIVE_WEBHOOK_SUPPRESS_MS) {
            continue;
          }
          polledRepos.push(repo);
          const cursorKey = `${ownerId}:${repo}`;
          const headers: Record<string, string> = {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${ghToken}`,
            "user-agent": "horizon-control-plane",
          };
          const prevEtag = etags.get(cursorKey);
          if (prevEtag) {
            headers["if-none-match"] = prevEtag;
          }

          let res: Response;
          try {
            res = await fetchImpl(`https://api.github.com/repos/${repo}/events?per_page=20`, {
              headers,
              signal: AbortSignal.timeout(10_000),
            });
          } catch {
            continue;
          }

          if (res.status === 304) {
            notModified += 1;
            continue;
          }
          if (!res.ok) {
            continue;
          }
          const nextEtag = res.headers.get("etag");
          if (nextEtag) {
            etags.set(cursorKey, nextEtag);
          }

          let items: Record<string, unknown>[] = [];
          try {
            const parsed: unknown = await res.json();
            if (Array.isArray(parsed)) {
              items = parsed.filter((x): x is Record<string, unknown> =>
                Boolean(x && typeof x === "object"),
              );
            }
          } catch {
            continue;
          }
          if (items.length === 0) {
            continue;
          }

          const newestId = typeof items[0]?.id === "string" ? items[0].id : undefined;
          const prevId = lastEventIds.get(cursorKey);
          if (!prevId) {
            // Baseline watermark on first observation so restarts never replay historical noise.
            if (newestId) {
              lastEventIds.set(cursorKey, newestId);
            }
            continue;
          }
          if (newestId) {
            lastEventIds.set(cursorKey, newestId);
          }

          const fresh: Record<string, unknown>[] = [];
          for (const item of items) {
            if (typeof item.id === "string" && item.id === prevId) {
              break;
            }
            fresh.push(item);
            if (fresh.length >= 10) {
              break;
            }
          }

          // Emit oldest -> newest so timeline order stays monotonic.
          fresh.reverse();
          const matchedCrews = options
            .getState()
            .crews.filter((c) => c.ownerId?.trim() === ownerId && isGitHubCrew(c));
          for (const rawEvt of fresh) {
            const norm = normalizeGitHubEvent(repo, rawEvt);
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
        }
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
