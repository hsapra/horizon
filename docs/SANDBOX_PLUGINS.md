# Writing a Horizon Sandbox Provider Plugin

Horizon decouples crew orchestration from execution environments through `SandboxProviderPlugin` in `packages/sandbox/src/providers.ts`. Adding a new cloud microVM, container runtime, or private runner takes one small file and zero UI changes.

## 1. Implement `SandboxProviderPlugin`

```ts
import type { SandboxDriver, SandboxProviderPlugin } from "@horizon/sandbox";

export const myProvider: SandboxProviderPlugin = {
  manifest: {
    id: "my-provider",
    displayName: "My MicroVM Cloud",
    description: "Fast isolated microVMs with sleep/wake.",
    logoId: "http-microvm", // or add an inline monochrome SVG in ProviderLogo.tsx
    isolation: "microvm",
    outboundOnly: false,
    supportsPauseResume: true,
    configFields: [
      { key: "apiKey", label: "API Key", type: "secret", required: true },
      { key: "region", label: "Region", type: "string", required: false, placeholder: "us-east-1" },
    ],
  },

  validateConfig(config) {
    return config.apiKey?.trim() ? [] : ["apiKey is required"];
  },

  async healthCheck(config) {
    // Verify API key against provider health endpoint
    return { healthy: true, detail: "Connected." };
  },

  async createDriver(config): Promise<SandboxDriver> {
    return {
      kind: "oci",
      binary: "my-provider",
      async start(options) {
        // Boot isolated sandbox passing ONLY short-lived HORIZON_ACCESS_TOKEN & HORIZON_REFRESH_TOKEN
        // Never inject raw connector secrets or org API keys into sandbox env.
        return { id: options.sandboxId, kind: "oci", containerName: "remote-id" };
      },
      async exec(handle, command, timeoutMs) {
        return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
      },
      async pause(handle) { /* optional */ },
      async resume(handle) { /* optional */ },
      async stop(handle) { /* tear down sandbox */ },
    };
  },
};
```

## 2. Register With `SandboxProviderRegistry`

Register your plugin in `createSandboxProviderRegistry()` inside `packages/sandbox/src/providers.ts`. Onboarding and Workspace Settings automatically discover `manifest.configFields` from `GET /api/sandboxes/providers` and test connectivity via `POST /api/sandboxes/test`.

## 3. Security Invariants (ADR 0002)

Every sandbox provider plugin MUST preserve Horizon's zero-secret execution boundary:
1. Pass **only** short-lived capability tokens (`HORIZON_ACCESS_TOKEN`, `HORIZON_REFRESH_TOKEN`) and the proxy endpoint (`HORIZON_PROXY_SOCKET` or `HORIZON_PROXY_URL`) into the sandbox.
2. Never pass host environment variables or raw connector credentials into the sandbox.
3. Enforce memory, CPU, PID, and execution timeout ceilings from `SandboxStartOptions.limits`.

## 4. Built-in Provider: Modal

Horizon ships a native Modal provider (`createModalProvider()` in `packages/sandbox/src/modal-provider.ts`, exported from `packages/sandbox/src/index.ts`) with manifest id `modal`. It runs sandboxes as Modal cloud containers (`isolation: oci-container`, `outboundOnly: false`, `supportsPauseResume: false`) using `/workspace` as the working directory.

Config fields: `tokenId` (falls back to `MODAL_TOKEN_ID`), `tokenSecret` (falls back to `MODAL_TOKEN_SECRET`), and optional `appName` (default `horizon-sandboxes`) and `image` (default `node:22-bookworm-slim`). Optional `baseUrl` points the provider at a custom REST bridge instead of the native Modal SDK. It must be a valid URL using `http` or `https`; any other protocol fails `validateConfig`. As with every provider, host secrets are never forwarded into the sandbox (see section 3).
