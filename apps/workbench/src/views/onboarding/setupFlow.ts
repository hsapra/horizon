import type { Crew, HorizonWorkbenchState, OrgMember } from "@horizon/core";
import type {
  ApiError,
  Doctor,
  Invite,
  InviteRole,
  JoinSession,
  ModelProvider,
  SandboxProviderManifest,
} from "../../api/controlPlane";

export type Connection = "probing" | "live" | "offline";
export type SetupStep = "org" | "sandbox" | "models" | "access" | "crew";

export const SETUP_STEPS: readonly { readonly id: SetupStep; readonly label: string }[] = [
  { id: "org", label: "Organization" },
  { id: "sandbox", label: "Sandboxes" },
  { id: "models", label: "Models" },
  { id: "access", label: "Tools & team" },
  { id: "crew", label: "First crew" },
];

export interface OrgDraft {
  readonly orgName: string;
  readonly adminName: string;
  readonly teams: readonly string[];
  readonly loadSamples: boolean;
}

export const DEFAULT_TEAMS = ["Engineering", "Product", "Sales", "Operations"];

export function parseTeams(text: string): readonly string[] {
  return [
    ...new Set(
      text
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean),
    ),
  ];
}

export function validateOrg(
  org: OrgDraft,
): Partial<Record<"orgName" | "adminName" | "teams", string>> {
  return {
    ...(org.orgName.trim() ? {} : { orgName: "Add your organization's name." }),
    ...(org.adminName.trim() ? {} : { adminName: "Add your name." }),
    ...(org.teams.length > 0 ? {} : { teams: "Add at least one team." }),
  };
}

const LOCAL_SANDBOX = "local-container";

export const FALLBACK_PROVIDERS: readonly SandboxProviderManifest[] = [
  {
    id: LOCAL_SANDBOX,
    displayName: "Local host container",
    description: "Runs on this machine. $0, no network needed.",
    logoId: "local-container",
    isolation: "oci-container",
    outboundOnly: false,
    supportsPauseResume: false,
    configFields: [],
  },
  {
    id: "e2b",
    displayName: "E2B",
    description: "Cloud microVMs that start in under a second.",
    logoId: "e2b",
    isolation: "microvm",
    outboundOnly: false,
    supportsPauseResume: true,
    configFields: [
      { key: "apiKey", label: "API key", type: "secret", required: true, placeholder: "e2b_…" },
    ],
  },
  {
    id: "daytona",
    displayName: "Daytona",
    description: "Managed cloud workspaces for longer jobs.",
    logoId: "daytona",
    isolation: "oci-container",
    outboundOnly: false,
    supportsPauseResume: true,
    configFields: [
      { key: "apiKey", label: "API key", type: "secret", required: true },
      {
        key: "apiUrl",
        label: "API URL",
        type: "url",
        required: false,
        placeholder: "https://app.daytona.io/api",
      },
    ],
  },
  {
    id: "http-microvm",
    displayName: "Your microVM host",
    description: "Any microVM service that speaks the Horizon HTTP sandbox API.",
    logoId: "http-microvm",
    isolation: "microvm",
    outboundOnly: false,
    supportsPauseResume: true,
    configFields: [
      {
        key: "endpoint",
        label: "Endpoint",
        type: "url",
        required: true,
        placeholder: "https://vm.example.com",
      },
      { key: "token", label: "Access token", type: "secret", required: true },
    ],
  },
  {
    id: "remote-runner",
    displayName: "Remote runner",
    description: "A VPC host or spare machine that dials out to this one.",
    logoId: "remote-runner",
    isolation: "remote-host",
    outboundOnly: true,
    supportsPauseResume: false,
    configFields: [],
  },
];

export function missingConfigFields(
  manifest: SandboxProviderManifest,
  config: Record<string, string>,
): readonly string[] {
  return manifest.configFields
    .filter((f) => {
      const value = (config[f.key] ?? "").trim();
      if (!value) {
        return f.required;
      }
      if (f.type === "url") {
        return !URL.canParse(value);
      }
      return f.type === "number" && !Number.isFinite(Number(value));
    })
    .map((f) => f.key);
}

export type ModelState = "ready" | "checking" | "signed_out" | "missing" | "unknown";

export interface ModelRow {
  readonly id: ModelProvider;
  readonly name: string;
  readonly state: ModelState;
  readonly detail: string | null;
}

const MODEL_NAMES: Record<ModelProvider, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  ollama: "Ollama",
  openrouter: "OpenRouter",
};

function modelState(
  id: ModelProvider,
  doctor: Doctor,
): { readonly state: ModelState; readonly detail: string | null } {
  if (id === "openrouter") {
    return { state: "missing", detail: "API key" };
  }
  if (id === "ollama") {
    return doctor.ollamaReachable
      ? { state: "ready", detail: `${doctor.ollamaModels.length} local models` }
      : { state: "missing", detail: "Not running" };
  }
  const cli = doctor.clis.find((c) => c.id === id);
  if (!cli?.installed) {
    return { state: "missing", detail: "CLI not installed" };
  }
  return cli.authenticated
    ? { state: "ready", detail: null }
    : { state: "signed_out", detail: "Not signed in" };
}

export function modelRows(
  doctor: Doctor | null,
  connection: Connection,
  verified: ReadonlySet<ModelProvider>,
): readonly ModelRow[] {
  return (Object.keys(MODEL_NAMES) as ModelProvider[]).map((id) => {
    const name = MODEL_NAMES[id];
    if (verified.has(id)) {
      return { id, name, state: "ready", detail: null };
    }
    if (connection === "offline") {
      return { id, name, state: "unknown", detail: null };
    }
    return doctor
      ? { id, name, ...modelState(id, doctor) }
      : { id, name, state: "checking", detail: null };
  });
}

export function canAdvance(
  step: SetupStep,
  org: OrgDraft,
  connection: Connection,
  orgExists: boolean,
): boolean {
  if (step !== "org") {
    return true;
  }
  return connection !== "probing" && (orgExists || Object.keys(validateOrg(org)).length === 0);
}

export function applyOrgSetup(state: HorizonWorkbenchState, org: OrgDraft): HorizonWorkbenchState {
  const admin = {
    id: "usr-admin",
    name: org.adminName.trim(),
    role: "Org Admin",
    team: org.teams[0] ?? "general",
    personalConnectors: [],
    subSessionPolicy: "Can configure the org, crews, and connectors",
  };
  const base = {
    ...state,
    orgName: org.orgName.trim(),
    orgMembers: [admin, ...(org.loadSamples ? state.orgMembers : [])],
  };
  if (org.loadSamples) {
    return base;
  }
  return {
    ...base,
    crews: [],
    inbox: [],
    threads: [],
    workingNow: [],
    upcoming: [],
    artifacts: [],
    metaProposals: [],
    refiningScenarios: [],
    busEvents: [],
    decisionLedger: [],
    proceduralMemory: [],
  };
}

export type CheckState = "running" | "ok" | "failed";

export interface HostCheck {
  readonly id: string;
  readonly label: string;
  readonly state: CheckState;
  readonly detail: string;
}

export function hostChecks(doctor: Doctor | null, connection: Connection): readonly HostCheck[] {
  if (connection === "probing") {
    return [
      ["node", "Node 22.13+"],
      ["sandbox", "Local sandbox runtime"],
      ["proxy", "Local proxy"],
    ].map(([id = "", label = ""]) => ({
      id,
      label,
      state: "running",
      detail: "Checking…",
    }));
  }
  const unknown = "Checked by the control plane once it runs";
  return [
    {
      id: "node",
      label: "Node 22.13+",
      state: doctor?.nodeOk ? "ok" : "failed",
      detail: doctor ? `Node ${doctor.nodeVersion}` : unknown,
    },
    {
      id: "sandbox",
      label: "Local sandbox runtime",
      state: doctor?.sandbox ? "ok" : "failed",
      detail: doctor
        ? doctor.sandbox
          ? `${doctor.sandbox.kind} · ${doctor.sandbox.binary}`
          : "No container runtime found"
        : unknown,
    },
    {
      id: "proxy",
      label: "Local proxy",
      state: doctor?.proxyActive ? "ok" : "failed",
      detail: doctor ? "Crews never see raw keys. Every call goes through this host." : unknown,
    },
  ];
}

export type InviteState =
  | { readonly kind: "idle" }
  | { readonly kind: "creating" }
  | { readonly kind: "ready"; readonly invite: Invite }
  | { readonly kind: "error"; readonly error: ApiError };

export type InviteAction =
  | { readonly type: "create" }
  | { readonly type: "created"; readonly invite: Invite }
  | { readonly type: "failed"; readonly error: ApiError }
  | { readonly type: "reset" };

export function inviteReducer(_state: InviteState, action: InviteAction): InviteState {
  switch (action.type) {
    case "create":
      return { kind: "creating" };
    case "created":
      return { kind: "ready", invite: action.invite };
    case "failed":
      return { kind: "error", error: action.error };
    case "reset":
      return { kind: "idle" };
  }
}

export const ROLE_LABEL: Record<InviteRole, string> = {
  member: "Member",
  builder: "Crew Builder",
  admin: "Admin",
};

export interface InviteClaims {
  readonly role: InviteRole;
  readonly team: string;
  readonly expMs: number;
  readonly name?: string;
}

export function decodeInvite(token: string): InviteClaims | null {
  try {
    const [b64] = token.split(".");
    const claims = JSON.parse(
      atob((b64 ?? "").replaceAll("-", "+").replaceAll("_", "/")),
    ) as Partial<InviteClaims>;
    if (!claims.role || !(claims.role in ROLE_LABEL) || typeof claims.expMs !== "number") {
      return null;
    }
    return {
      role: claims.role,
      team: claims.team ?? "general",
      expMs: claims.expMs,
      ...(typeof claims.name === "string" && claims.name.trim()
        ? { name: claims.name.trim() }
        : {}),
    };
  } catch {
    return null;
  }
}

export function joinErrorCopy(error: ApiError): string {
  switch (error) {
    case "invite_used":
      return "This invite was already used. Ask an admin for a new link.";
    case "invite_expired":
      return "This invite expired. Ask an admin for a new link.";
    case "invalid_invite":
      return "This invite link isn't valid. Check that you copied all of it.";
    case "offline":
      return "Can't reach the Horizon control plane. Try again in a moment.";
    default:
      return "Something went wrong joining. Try again.";
  }
}

export function joinMember(
  state: HorizonWorkbenchState,
  session: JoinSession,
  personalTools: readonly string[],
): HorizonWorkbenchState {
  if (state.orgMembers.some((m) => m.id === session.userId)) {
    return state;
  }
  return {
    ...state,
    orgMembers: [
      ...state.orgMembers,
      {
        id: session.userId,
        name: session.name,
        role: ROLE_LABEL[session.role],
        team: session.team,
        personalConnectors: [...personalTools],
        subSessionPolicy: "Personal tools stay private to this sub-session",
      },
    ],
  };
}

export function reconcileUserId(members: readonly OrgMember[], userId: string): string {
  return members.some((m) => m.id === userId) ? userId : (members[0]?.id ?? userId);
}

export function crewsInPool(crews: readonly Crew[], poolId: string): readonly Crew[] {
  return crews.filter((c) => c.sandboxPoolId === poolId);
}
