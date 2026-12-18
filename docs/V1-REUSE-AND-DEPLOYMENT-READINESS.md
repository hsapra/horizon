# Horizon V2 — Deployment Portability & Selective V1 Infrastructure Reuse Catalog

> **V1 Reference Snapshot:** Branch `archive/v1`, tag `v1-final`, commit `0a8a82aa80ffc28b444806d03bee3669850ff643`
> **Porting Policy:** Per `AGENTS.md` §5, V1 is reference code only — never an architectural dependency. Only small, contract-compatible primitives are selected for Session 16 deployment packaging; legacy crew/daemon/Workbench runtime internals remain retired.

---

## 1. Deployment Target: Single-Tenant Intelligence Appliance

Horizon V2 is designed as a **general-purpose goal-native single-tenant intelligence appliance** with **zero mandatory dependency on a centralized Horizon control plane** (`controlPlane: "none"` enforced in `src/runtime/config.ts`).

| Deployment Mode | Storage | Inference Endpoint | Sandbox Provider | Secrets |
| --- | --- | --- | --- | --- |
| `self_hosted` | Local SQLite WAL (`storage.dbPath`) + `VACUUM INTO` backups | Local Ollama/vLLM (`openai_compatible`) or BYO HTTP API | Local OCI (Docker/Podman) or Apple Container (`SandboxProvider`) | Allowlisted env or encrypted host vault (`SecretProvider`) |
| `on_prem` | Dedicated local/attached SSD SQLite WAL | Air-gapped internal `openai_compatible` endpoint | Local OCI / air-gapped microVM (`--network=none`) | Customer KMS / encrypted host vault (`SecretProvider`) |
| `byoc` (Customer Cloud) | Tenant-scoped EBS/PD volume SQLite (or future PG adapter behind `OperationalStore`) | Customer cloud gateway / Bedrock / Vertex / Azure OpenAI | Customer VPC container / microVM (`SandboxProvider`) | Customer cloud secret manager via `SecretProvider` |
| `dedicated_managed` | Isolated single-tenant persistent volume | Tenant-selected inference endpoint | Dedicated Modal / OCI / microVM backend | Tenant-isolated `SecretProvider` |

### Deployment-Portable Boundaries Established (Pre-Session 16)
1. **Runtime Service vs CLI Separation:** `src/runtime/service.ts` (`createHorizonRuntimeService`) owns lifecycle (`start`, crash `recoverOutstandingWork`, graceful `shutdown` draining in-flight activations, `getHealth`, sanitized `getDiagnostics`, `backupStorage`) independently of `src/cli/index.ts`, which acts as a thin command client.
2. **External Configuration (`src/runtime/config.ts`):** Validates `HorizonRuntimeConfig` strictly at trust boundaries; rejects inline credentials (`apiKey`, `token`, `secret`) and forbids centralized control-plane coupling.
3. **Scoped Secrets (`src/runtime/secrets.ts`):** Enforces strict scope separation (`inference`, `sandbox`, `connector:<name>`) via allowlisted env or in-memory providers plus `redactSecrets`, ensuring model contexts and diagnostics never receive raw credentials.
4. **Provider-Neutral Inference (`src/runtime/model-provider.ts`):** Horizon owns the entire reasoning loop (`runBoundedActivation`). Supports `scripted`, `openai_compatible` (`/v1/chat/completions`), `anthropic_messages`, and `custom` endpoints with zero Claude CLI harness semantics or filesystem assumptions.
5. **Replaceable Sandbox Providers (`src/runtime/sandbox-provider.ts`):** Clean `SandboxProvider` + `SandboxProviderRegistry` defaulting to `FAIL_CLOSED_SANDBOX_PROVIDER` (`ISOLATION_UNAVAILABLE`) until a certified backend is wired in Session 16.

---

## 2. Selective V1 Reuse Inventory (`v1-final`, `0a8a82a`)

### Recommended for Selective Salvage in Session 16

| V1 Source Path (`0a8a82a`) | Reusable Primitive | Fit to V2 Contract | Contract / Authority Impact | Known V1 Weaknesses Explicitly **NOT** to Port |
| --- | --- | --- | --- | --- |
| `packages/sandbox/src/drivers.ts` (`buildContainerRunArgs`) | Pure OCI / Apple Container CLI flag builder (`--network=none`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, Unix socket mount `/run/horizon/proxy.sock`, token names passed via env rather than argv) | Implements a concrete `oci_container` / `apple_container` `SandboxProvider` in `src/runtime/sandbox-provider.ts` | Preserves `I09` & `I11` by isolating generated code from host fs, network, SQLite, and secrets | **DO NOT port `"scoped-host"` fallback** (`LocalSandboxKind`): violates V2 fail-closed isolation (`I09`). |
| `packages/sandbox/docker/Dockerfile` | Non-root (`uid 1001`) sandbox image with read-only rootfs expectations, `/workspace` + `/horizon-sdk` + `/run/horizon` | Base image recipe for Session 16 certified local OCI sandbox | No authority granted inside container; all external actions must traverse Unix socket RPC | Trim browser/Playwright layers into an optional image variant so core code-mode image stays minimal. |
| `packages/sandbox/src/providers.ts` & `packages/sandbox/src/modal-provider.ts` | Plug-and-play `SandboxProviderPlugin` lifecycle (`validateConfig`, `healthCheck`, `createDriver`) + testable `ModalSdkClientLike` adapter | Maps directly onto V2 `SandboxProvider` (`src/runtime/sandbox-provider.ts`) for BYOC / remote microVM | Credentials must come strictly from V2 `SecretProvider("sandbox", ref)` | Remove V1 UI metadata (`logoId`, Workbench labels) and disallow unverified remote endpoints without TLS/auth checks. |
| `packages/sandbox/src/sdk.ts` & `apps/server/src/code-mode-bridge.ts` | Zero-secret Unix-socket HTTP client (`_UnixHTTPConnection`) + short-lived run-scoped bearer token revoked immediately on run exit | Transport bridge connecting isolated generated code strictly into V2 `CapabilityGateway` (`submitInvocation` + `dispatchInvocation`) | Every tool RPC from sandbox MUST enter V2 `CapabilityGateway` & kernel (`I01`, `I03`, `I05`) | **DO NOT port V1 `Crew`, `HorizonWorkbenchState`, or `guardrail-gate` coupling**; replace with V2 `TrustedExecutionContext` bound to a single `GoalId` + attenuated `GrantId`. |
| `apps/server/src/vault.ts` (`EncryptedHostVault`) | AES-256-GCM encrypted-at-rest host secret file (`vault.enc` + `0o600` `vault.key`) | Implements a persistent `SecretProvider` backend for `self_hosted` / `on_prem` appliances | Keeps raw secrets on host disk, scoped per `SecretScope` | **FIX V1 silent-wipe defect:** V1 catches decryption errors with `catch { payload = { byName: {}, byId: {} }; }`, risking silent credential wipe on corruption. V2 MUST fail closed on vault decrypt failure! |
| `Dockerfile` & `docker-compose.yml` | Multi-stage non-root (`uid 10001`) appliance container, `/data` persistent volume, `/api/health` HEALTHCHECK | Starting template for Session 16 single-tenant appliance container & Compose stack | Maps directly to `HorizonRuntimeService` (`getHealth()`, `storage.dbPath = /data/horizon.sqlite`) | Drop V1 Workbench UI build, V1 daemon entrypoint, and unauthenticated defaults; wire explicit `HORIZON_CONFIG_PATH`. |
| `apps/server/src/llm-adapter.ts` | Multi-provider endpoint taxonomy (`openai`, `anthropic`, `ollama`, `openrouter`) | Reference for extending `src/runtime/model-provider.ts` | Scoped secret resolution only; unknown usage reported as `"unknown"` | **DO NOT port** V1 `mode: "cli"` default, `$0.01` fabricated cost, or silent offline fake-JSON fallback. |

### Explicitly Retired V1 Internals (NEVER Port)
- `apps/server/src/daemon.ts`, `crew-runner.ts`, `crew-backlog.ts`, `crew-planner.ts`, `crew-policy.ts` (V1 crew aggregate, duplicated dispatch path, JSON backlog).
- `apps/workbench/**` and `apps/server/src/persistence.ts` (Workbench-state canonical model).
- `packages/sandbox/src/types.ts` `"scoped-host"` pseudo-sandbox fallback.

---

## 3. Session 16 Handoff Checklist (Deployment Packaging & Operational Readiness)

Session 16 should build directly on the boundaries now in `src/runtime/{config,secrets,sandbox-provider,service}.ts`:
1. **HTTP Appliance Server Wrapper (`src/server/index.ts`):** Thin authenticated HTTP transport exposing `/healthz`, `/readyz`, `/diagnostics`, and goal lifecycle endpoints over `HorizonRuntimeService`, with `SIGINT`/`SIGTERM` wired directly to `service.shutdown()`.
2. **Certified Local OCI Sandbox Plugin:** Salvage `buildContainerRunArgs` (minus `"scoped-host"`) from V1 into an `OciSandboxProvider` implementing `SandboxProvider`, plus a Unix-socket capability bridge into V2 `CapabilityGateway`, and pass hostile escape tests (filesystem, network, SQLite, env secret probes) to complete Session 12 untrusted code mode.
3. **Fail-Closed Encrypted Vault `SecretProvider`:** Salvage AES-256-GCM encryption from V1 `vault.ts` with fail-closed corruption handling.
4. **Appliance Packaging & Smoke Tests:** Minimal V2 `Dockerfile` + `docker-compose.yml` mounting `/data`, backup/restore runbook, and containerized startup/crash/shutdown verification.
