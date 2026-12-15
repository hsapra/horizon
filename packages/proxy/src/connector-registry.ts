import {
  type ConnectorOptions,
  createGitHubConnectorTools,
  createSlackConnectorTools,
} from "./connectors.js";
import {
  createDatadogConnectorTools,
  createPostHogConnectorTools,
  createSentryConnectorTools,
  parseDatadogCredential,
  parsePostHogCredential,
} from "./telemetry-connectors.js";
import type { RpcToolDefinition } from "./types.js";

export type OrgConnectorId = "github" | "slack" | "teams" | "sentry" | "datadog" | "posthog";

export interface ConnectorVerificationResult {
  readonly healthy: boolean;
  readonly detail: string;
  readonly account?: string;
}

export interface ConnectorPlugin {
  readonly id: OrgConnectorId;
  readonly displayName: string;
  readonly category: "surface" | "observability";
  readonly verify: (
    secret: string,
    fetchImpl: typeof fetch,
  ) => Promise<ConnectorVerificationResult>;
  readonly createTools: (options?: ConnectorOptions) => readonly RpcToolDefinition[];
}

export class ConnectorPluginRegistry {
  readonly #plugins = new Map<OrgConnectorId, ConnectorPlugin>();

  register(plugin: ConnectorPlugin): this {
    this.#plugins.set(plugin.id, plugin);
    return this;
  }

  get(id: string): ConnectorPlugin | undefined {
    return this.#plugins.get(id as OrgConnectorId);
  }

  list(): readonly ConnectorPlugin[] {
    return [...this.#plugins.values()];
  }

  ids(): readonly OrgConnectorId[] {
    return [...this.#plugins.keys()];
  }
}

export const DEFAULT_CONNECTOR_REGISTRY = new ConnectorPluginRegistry()
  .register({
    id: "slack",
    displayName: "Slack",
    category: "surface",
    createTools: createSlackConnectorTools,
    async verify(raw, fetchImpl) {
      const secret = raw.trim();
      if (!secret) {
        return { healthy: false, detail: "Slack bot token is required." };
      }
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
    },
  })
  .register({
    id: "github",
    displayName: "GitHub",
    category: "surface",
    createTools: createGitHubConnectorTools,
    async verify(raw, fetchImpl) {
      const secret = raw.trim();
      if (!secret) {
        return { healthy: false, detail: "GitHub token is required." };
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
    },
  })
  .register({
    id: "teams",
    displayName: "Microsoft Teams",
    category: "surface",
    createTools: () => [],
    async verify(raw) {
      const secret = raw.trim();
      if (!secret) {
        return { healthy: false, detail: "Token or webhook URL is required." };
      }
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
    },
  })
  .register({
    id: "sentry",
    displayName: "Sentry",
    category: "observability",
    createTools: createSentryConnectorTools,
    async verify(raw, fetchImpl) {
      const secret = raw.trim();
      if (!secret) {
        return { healthy: false, detail: "Sentry auth token is required." };
      }
      try {
        const res = await fetchImpl("https://sentry.io/api/0/organizations/", {
          headers: { authorization: `Bearer ${secret}` },
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          return { healthy: false, detail: `Sentry auth failed (HTTP ${res.status})` };
        }
        const orgs = (await res.json()) as { slug?: string; name?: string }[];
        const label = orgs[0]?.name || orgs[0]?.slug;
        return {
          healthy: true,
          detail: `Connected to Sentry${label ? ` (${label})` : ""}.`,
          ...(label ? { account: label } : {}),
        };
      } catch (err) {
        return {
          healthy: false,
          detail: err instanceof Error ? err.message : "Could not reach Sentry API",
        };
      }
    },
  })
  .register({
    id: "datadog",
    displayName: "Datadog",
    category: "observability",
    createTools: createDatadogConnectorTools,
    async verify(raw, fetchImpl) {
      const { apiKey, appKey, site } = parseDatadogCredential(raw);
      if (!apiKey) {
        return {
          healthy: false,
          detail: "Enter Datadog credentials as apiKey:appKey (or apiKey:appKey@site).",
        };
      }
      try {
        const res = await fetchImpl(`https://api.${site}/api/v1/validate`, {
          headers: {
            "DD-API-KEY": apiKey,
            ...(appKey ? { "DD-APPLICATION-KEY": appKey } : {}),
          },
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          return { healthy: false, detail: `Datadog auth failed (HTTP ${res.status})` };
        }
        const data = (await res.json()) as { valid?: boolean };
        if (data.valid === false) {
          return { healthy: false, detail: "Datadog API key is not valid." };
        }
        return {
          healthy: true,
          detail: `Connected to Datadog (${site})${appKey ? "" : " — add :appKey for log/metric queries"}.`,
          account: site,
        };
      } catch (err) {
        return {
          healthy: false,
          detail: err instanceof Error ? err.message : "Could not reach Datadog API",
        };
      }
    },
  })
  .register({
    id: "posthog",
    displayName: "PostHog",
    category: "observability",
    createTools: createPostHogConnectorTools,
    async verify(raw, fetchImpl) {
      const { apiKey, host } = parsePostHogCredential(raw);
      if (!apiKey) {
        return { healthy: false, detail: "PostHog Personal API Key is required." };
      }
      try {
        const res = await fetchImpl(`${host}/api/projects/`, {
          headers: { authorization: `Bearer ${apiKey}` },
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          return { healthy: false, detail: `PostHog auth failed (HTTP ${res.status})` };
        }
        const data = (await res.json()) as { results?: { name?: string; id?: number }[] };
        const project = data.results?.[0];
        const label = project?.name ?? (project?.id ? `Project ${project.id}` : undefined);
        return {
          healthy: true,
          detail: `Connected to PostHog${label ? ` (${label})` : ""}.`,
          ...(label ? { account: label } : {}),
        };
      } catch (err) {
        return {
          healthy: false,
          detail: err instanceof Error ? err.message : "Could not reach PostHog API",
        };
      }
    },
  });
