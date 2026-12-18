import {
  type CrewMode,
  type CrewModelTier,
  type CrewPlan,
  type HorizonWorkbenchState,
  type InboxResolutionInput,
  type OrgMember,
  type SandboxPool,
  addGuardrail,
  addNudge,
  appendThreadMessage,
  applyRefiningCorrection,
  archiveCrew,
  assignCrewToSandbox,
  createInitialWorkbenchState,
  evaluateInterCrewBoundary,
  launchCrew,
  memberTeams,
  modePatch,
  removeGuardrail,
  removeNudge,
  resolveInboxItem,
  rollbackCanary,
  rollbackMetaPatch,
  simulateScenarios,
  startThread,
  toggleCollaborator,
  toggleGuardrail,
  updateCrewSettings,
  updateGuardrail,
  updateMetricTarget,
  visibleThreads,
} from "@horizon/core";
import { getDesktopBridge } from "@horizon/desktop";
import { useEffect, useMemo, useState } from "react";
import {
  API_BASE,
  type InviteRole,
  type JoinSession,
  type WorkspaceChatAttachment,
  type WorkspaceChatMode,
  createControlPlane,
  mergeServerState,
  toBusEvent,
} from "./api/controlPlane";
import {
  AmbientBackdrop,
  BACKDROP_OPTIONS,
  useBackdropPreference,
} from "./components/AmbientBackdrop";
import { Sidebar } from "./shell/Sidebar";
import { type Crumb, type SearchEntry, TopBar } from "./shell/TopBar";
import {
  CREW_TAB_LABEL,
  type CrewTab,
  type Route,
  hashForRoute,
  routeFromHash,
} from "./shell/route";
import { KnowledgeView } from "./views/KnowledgeView";
import { type InboxResolveResult, ReviewView } from "./views/ReviewView";
import { ThreadView } from "./views/ThreadView";
import { ActivityView } from "./views/activity/ActivityView";
import { type CommandChatMessage, CommandChatView } from "./views/chat/CommandChatView";
import { type CrewActions, CrewView } from "./views/crew/CrewView";
import { CrewsHome } from "./views/home/CrewsHome";
import { NewCrewChat } from "./views/new-crew/NewCrewChat";
import { JoinView } from "./views/onboarding/JoinView";
import { SetupWizard } from "./views/onboarding/SetupWizard";
import { SignedOutView } from "./views/onboarding/SignedOutView";
import {
  type Connection,
  type OrgDraft,
  applyOrgSetup,
  joinMember,
  reconcileUserId,
} from "./views/onboarding/setupFlow";
import { WorkspaceSettingsView } from "./views/settings/WorkspaceSettingsView";
import { useHostInfo } from "./views/shared/useHostInfo";

const SESSION_KEY = "horizon.session";
const SIGNIN_HASH_PREFIX = "#signin=";

function readSession(): string | null {
  try {
    return localStorage.getItem(SESSION_KEY);
  } catch {
    return null;
  }
}

function saveSession(token: string | null) {
  try {
    if (token) {
      localStorage.setItem(SESSION_KEY, token);
    } else {
      localStorage.removeItem(SESSION_KEY);
    }
  } catch {
    // Storage can be unavailable in private windows; the session then lasts for this tab.
  }
}

function consumeSigninHash(): string | null {
  if (typeof location === "undefined" || !location.hash.startsWith(SIGNIN_HASH_PREFIX)) {
    return null;
  }
  const raw = location.hash.slice(SIGNIN_HASH_PREFIX.length);
  let token: string;
  try {
    token = decodeURIComponent(raw).trim();
  } catch {
    token = raw.trim();
  }
  history.replaceState(null, "", `${location.pathname}${location.search}`);
  if (!token) {
    return null;
  }
  saveSession(token);
  return token;
}

export function App() {
  const [state, setState] = useState<HorizonWorkbenchState>(() => createInitialWorkbenchState());
  const [route, setRoute] = useState<Route>(() => routeFromHash(location.hash) ?? { kind: "home" });
  const [userId, setUserId] = useState("usr-1");
  const [orgTeams, setOrgTeams] = useState<readonly string[]>([]);
  const [orgInitialized, setOrgInitialized] = useState<boolean | null>(null);
  const [serverOrgName, setServerOrgName] = useState<string | null>(null);
  const [authenticated, setAuthenticated] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [authenticatedRole, setAuthenticatedRole] = useState<InviteRole>("admin");
  const [authenticatedTeams, setAuthenticatedTeams] = useState<readonly string[]>([]);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(
    () => typeof window !== "undefined" && window.innerWidth < 768,
  );
  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
      return;
    }
    const mq = window.matchMedia("(max-width: 767px)");
    const onChange = (e: MediaQueryListEvent) => {
      if (e.matches) {
        setCollapsed(true);
      }
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  const [toast, setToast] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>("probing");
  const [wikiRevision, setWikiRevision] = useState(0);
  const [goalsRevision, setGoalsRevision] = useState(0);
  const [traceRevision, setTraceRevision] = useState(0);
  const [pendingThreadId, setPendingThreadId] = useState<string | null>(null);
  const [appliedThreadNudges, setAppliedThreadNudges] = useState<Readonly<Record<string, string>>>(
    {},
  );
  const [backdrop, setBackdrop] = useBackdropPreference();
  const [chatMessages, setChatMessages] = useState<readonly CommandChatMessage[]>([]);
  const [chatPending, setChatPending] = useState(false);
  const api = useMemo(() => {
    const client = createControlPlane();
    client.setToken(consumeSigninHash() ?? readSession());
    return client;
  }, []);
  const live = connection === "live";
  const host = useHostInfo(api, connection, authenticated);

  useEffect(() => {
    setUserId((id) => reconcileUserId(state.orgMembers, id));
  }, [state.orgMembers]);

  useEffect(() => {
    if (!authenticated) {
      api.setOnUnauthorized(null);
      return;
    }
    api.setOnUnauthorized(() => {
      saveSession(null);
      setAuthenticated(false);
      setSignedOut(true);
    });
    return () => api.setOnUnauthorized(null);
  }, [api, authenticated]);

  useEffect(() => {
    if (!live || !authenticated) {
      return;
    }
    return api.subscribe((evt) => {
      if (evt.topic === "goal.updated") {
        setGoalsRevision((n) => n + 1);
        return;
      }
      setState((prev) => ({ ...prev, busEvents: [toBusEvent(evt), ...prev.busEvents] }));
      if (evt.topic === "wiki.page.updated") {
        setWikiRevision((n) => n + 1);
      } else if (
        evt.topic === "crew.run.progress" ||
        evt.topic === "crew.kpi.updated" ||
        evt.topic === "meta.loop.completed"
      ) {
        setTraceRevision((n) => n + 1);
      }
      void api.getState().then((r) => r.ok && setState((prev) => mergeServerState(prev, r.data)));
    });
  }, [api, live, authenticated]);

  useEffect(() => {
    let cancelled = false;
    if (sessionAttempt > 0) {
      setConnection("probing");
    }
    void (async () => {
      const desktop = getDesktopBridge();
      const [found, desktopToken] = await Promise.all([
        api.probe(),
        desktop ? desktop.getSessionToken().catch(() => null) : Promise.resolve(null),
      ]);
      if (cancelled) {
        return;
      }
      if (!found) {
        setConnection("offline");
        setAuthenticated(false);
        setSignedOut(false);
        return;
      }
      setConnection("live");

      const storedToken = readSession() ?? api.getToken();
      if (storedToken) {
        api.setToken(storedToken);
      } else if (desktopToken) {
        api.setToken(desktopToken);
        saveSession(desktopToken);
      } else {
        api.setToken(null);
      }

      const orgToken = api.getToken();
      let org = await api.getOrg();
      if (!org.ok && org.error === "unauthorized" && desktopToken && orgToken !== desktopToken) {
        api.setToken(desktopToken);
        saveSession(desktopToken);
        org = await api.getOrg();
      }
      if (cancelled) {
        return;
      }
      if (!org.ok && org.error === "unauthorized") {
        saveSession(null);
        api.setToken(null);
        setAuthenticated(false);
        setSignedOut(true);
        return;
      }

      async function loadSession() {
        const sentToken = api.getToken();
        let [hydrated, me] = await Promise.all([api.getState(), api.getMe()]);
        const isUnauthorized = () =>
          (!hydrated.ok && hydrated.error === "unauthorized") ||
          (!me.ok && me.error === "unauthorized");
        if (isUnauthorized() && desktopToken && sentToken !== desktopToken) {
          api.setToken(desktopToken);
          saveSession(desktopToken);
          [hydrated, me] = await Promise.all([api.getState(), api.getMe()]);
        }
        return { hydrated, me, unauthorized: isUnauthorized() };
      }

      if (org.ok) {
        setOrgTeams(org.data.teams ?? []);
        setOrgInitialized(org.data.initialized);
        if (org.data.orgName.trim()) {
          setServerOrgName(org.data.orgName.trim());
        }
        if (!org.data.initialized) {
          setSignedOut(false);
          setRoute((prev) => (prev.kind === "join" ? prev : { kind: "setup" }));
          if (!api.getToken()) {
            setAuthenticated(false);
            return;
          }
          const { hydrated, me, unauthorized } = await loadSession();
          if (cancelled) {
            return;
          }
          if (unauthorized) {
            saveSession(null);
            api.setToken(null);
            setAuthenticated(false);
            return;
          }
          if (me.ok) {
            setAuthenticatedRole(me.data.session.role);
            setAuthenticatedTeams(me.data.session.teams);
          }
          if (hydrated.ok) {
            setState(hydrated.data);
            setAuthenticated(true);
            if (me.ok && me.data.session.userId) {
              setUserId(me.data.session.userId);
            }
          }
          return;
        }
      }

      const { hydrated, me, unauthorized } = await loadSession();
      if (cancelled) {
        return;
      }
      if (unauthorized) {
        saveSession(null);
        api.setToken(null);
        setAuthenticated(false);
        setSignedOut(true);
        return;
      }

      setSignedOut(false);
      if (me.ok) {
        setAuthenticatedRole(me.data.session.role);
        setAuthenticatedTeams(me.data.session.teams);
      }
      if (hydrated.ok) {
        setState(hydrated.data);
        setAuthenticated(true);
        if (me.ok && me.data.session.userId) {
          setUserId(me.data.session.userId);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, sessionAttempt]);

  useEffect(() => {
    const onHash = () => {
      const signinToken = consumeSigninHash();
      if (signinToken) {
        api.setToken(signinToken);
        setSessionAttempt((n) => n + 1);
        return;
      }
      const next = routeFromHash(location.hash);
      if (next) {
        setRoute(next);
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [api]);

  useEffect(() => {
    const hash = hashForRoute(route);
    if (location.hash !== hash) {
      history.replaceState(null, "", hash || location.pathname);
    }
  }, [route]);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") {
        if (signedOut || route.kind === "setup" || route.kind === "join") {
          return;
        }
        event.preventDefault();
        setRoute((prev) =>
          prev.kind === "crew" ? { kind: "chat", crewId: prev.crewId } : { kind: "chat" },
        );
      }
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [route.kind, signedOut]);

  function sync(
    request: Promise<{ readonly ok: boolean; readonly error?: string; readonly message?: string }>,
  ) {
    if (live) {
      void request.then((r) => {
        if (!r.ok && r.error !== "unauthorized") {
          notify(r.message ?? "Couldn't save to the control plane.");
        }
      });
    }
  }

  const threads = visibleThreads(state, userId);
  const openInbox = state.inbox.filter((i) => i.status === "open");
  const thread = route.kind === "thread" ? threads.find((t) => t.id === route.threadId) : undefined;
  const activeCrewId =
    route.kind === "crew"
      ? route.crewId
      : route.kind === "thread"
        ? (thread?.crewId ?? null)
        : null;
  const crew = state.crews.find((c) => c.id === activeCrewId);

  function notify(message: string) {
    setToast(message);
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 3200);
  }

  function go(next: Route) {
    setRoute(next);
    window.scrollTo({ top: 0 });
  }

  function openCrew(crewId: string, tab: CrewTab = "live") {
    go({ kind: "crew", crewId, tab });
  }

  function openThread(threadId: string) {
    go({ kind: "thread", threadId });
  }

  function handleNavigateHash(hash: string) {
    const parsed = routeFromHash(hash);
    if (parsed) {
      go(parsed);
    }
  }

  function cycleBackdrop() {
    const idx = BACKDROP_OPTIONS.findIndex((o) => o.id === backdrop);
    const next = BACKDROP_OPTIONS[(idx + 1) % BACKDROP_OPTIONS.length];
    if (next) {
      setBackdrop(next.id);
    }
  }

  async function handleSendWorkspaceChat(input: {
    readonly message: string;
    readonly crewId: string | null;
    readonly mode: WorkspaceChatMode;
    readonly attachments: readonly WorkspaceChatAttachment[];
  }) {
    const nowTime = new Date().toISOString().slice(11, 16);
    const userMsg: CommandChatMessage = {
      id: `chat_${Date.now()}_u`,
      role: "user",
      content: input.message,
      at: nowTime,
      mode: input.mode,
      ...(input.attachments.length > 0
        ? { attachmentNames: input.attachments.map((a) => a.name) }
        : {}),
    };
    const history = chatMessages
      .filter(
        (m): m is CommandChatMessage & { readonly role: "user" | "assistant" } =>
          m.role === "user" || m.role === "assistant",
      )
      .slice(-14)
      .map((m) => ({ role: m.role, content: m.content }));

    setChatMessages((prev) => [...prev, userMsg]);
    setChatPending(true);
    try {
      const res = await api.postWorkspaceChat({
        message: input.message,
        crewId: input.crewId,
        mode: input.mode,
        history,
        ...(input.attachments.length > 0 ? { attachments: input.attachments } : {}),
      });
      const replyTime = new Date().toISOString().slice(11, 16);
      if (!res.ok) {
        const errorRefs =
          res.error === "llm_unavailable" || res.error === "llm_error"
            ? [{ label: "Configure models", route: "#settings/models" }]
            : [];
        setChatMessages((prev) => [
          ...prev,
          {
            id: `chat_${Date.now()}_e`,
            role: "error",
            content:
              res.message ??
              (res.error === "offline"
                ? "The Horizon control plane is offline. Start it to use Command Chat."
                : "Command Chat couldn't complete this request."),
            at: replyTime,
            errorCode: res.error,
            references: errorRefs,
          },
        ]);
        return;
      }
      if (res.data.updatedState) {
        setState(res.data.updatedState);
      }
      const appliedCount = res.data.executedActions.filter((a) => a.ok).length;
      if (appliedCount > 0) {
        notify(
          appliedCount === 1
            ? (res.data.executedActions.find((a) => a.ok)?.label ?? "Applied 1 change.")
            : `Applied ${appliedCount} workspace changes.`,
        );
      }
      setChatMessages((prev) => [
        ...prev,
        {
          id: `chat_${Date.now()}_a`,
          role: "assistant",
          content: res.data.reply,
          at: replyTime,
          mode: res.data.mode,
          model: res.data.model,
          executedActions: res.data.executedActions,
          references: res.data.references,
        },
      ]);
    } finally {
      setChatPending(false);
    }
  }

  function handleSelectUser(nextUserId: string) {
    setUserId(nextUserId);
    const member = state.orgMembers.find((m) => m.id === nextUserId);
    if (thread?.scope === "personal" && thread.ownerId !== nextUserId) {
      openCrew(thread.crewId);
    }
    notify(`Switched to ${member?.name ?? "member"}'s sub-session.`);
  }

  function handleLaunch(input: {
    readonly name: string;
    readonly mode: CrewMode;
    readonly plan: CrewPlan;
    readonly modelTier?: CrewModelTier;
    readonly dailyBudgetUsd?: number;
  }) {
    const slug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const base = `crew/${slug || "new"}`;
    const crewId = state.crews.some((c) => c.id === base) ? `${base}-${Date.now()}` : base;
    const effectiveOwnerId = input.plan.ownerId ?? userId;
    const next = launchCrew(state, { crewId, ownerId: effectiveOwnerId, ...input });
    const created = next.crews.find((c) => c.id === crewId);
    const createdArtifacts = next.artifacts.filter((a) => a.crewId === crewId);
    const createdScenarios = next.refiningScenarios.filter((s) => s.crewId === crewId);
    setState(next);
    if (live && created) {
      void api
        .createCrew(created, { artifacts: createdArtifacts, scenarios: createdScenarios })
        .then((r) => {
          if (!r.ok && r.error !== "not_found") {
            notify("Couldn't save the crew to the control plane.");
          }
        });
    }
    go({ kind: "home" });
    notify(`${input.name} is running.`);
  }

  function openInboxItem(itemId: string) {
    setReviewId(itemId);
    go({ kind: "inbox" });
  }

  async function handleResolve(input: InboxResolutionInput): Promise<InboxResolveResult> {
    if (!live) {
      setState((prev) => resolveInboxItem(prev, input));
      notify(
        input.crystallizeToMemory
          ? "Resolved and saved to procedural memory."
          : "Resolved and recorded in the decision ledger.",
      );
      return { ok: true };
    }
    const r = await api.resolveInbox(input);
    if (!r.ok) {
      const errMsg =
        r.message ??
        (r.error === "not_crew_owner"
          ? "Only the crew owner can approve or decline this item."
          : r.error === "forbidden"
            ? "You don't have permission to resolve this item."
            : "Couldn't save to the control plane.");
      notify(errMsg);
      return { ok: false, error: errMsg };
    }
    const latest = await api.getState();
    if (latest.ok) {
      setState((prev) => mergeServerState(prev, latest.data));
    } else {
      setState((prev) => resolveInboxItem(prev, input));
    }
    notify(
      r.data.executedSummary
        ? `Executed: ${r.data.executedSummary}`
        : input.crystallizeToMemory
          ? "Resolved and saved to procedural memory."
          : "Resolved and recorded in the decision ledger.",
    );
    return {
      ok: true,
      ...(r.data.executedSummary ? { executedSummary: r.data.executedSummary } : {}),
    };
  }

  function handleAssign(crewId: string, poolId: string) {
    const moved = state.crews.find((c) => c.id === crewId);
    const pool = state.sandboxPools.find((p) => p.id === poolId);
    setState((prev) => assignCrewToSandbox(prev, crewId, poolId));
    if (moved && pool && moved.sandboxPoolId !== poolId) {
      sync(api.patchCrew(crewId, { sandboxPoolId: poolId }));
      notify(`${moved.name} now runs on ${pool.name}.`);
    }
  }

  function handleSetDefault(poolId: string) {
    const pool = state.sandboxPools.find((p) => p.id === poolId);
    setState((prev) => ({ ...prev, defaultSandboxPoolId: poolId }));
    notify(`${pool?.name ?? "Pool"} is now the org default.`);
    if (live) {
      void api.setDefaultSandbox(poolId).then((r) => {
        if (!r.ok && r.error !== "not_found") {
          notify("Couldn't save the default sandbox.");
        }
      });
    }
  }

  function handlePoolAdded(pool: SandboxPool) {
    setState((prev) => {
      const exists = prev.sandboxPools.some((p) => p.id === pool.id);
      return {
        ...prev,
        sandboxPools: exists
          ? prev.sandboxPools.map((p) => (p.id === pool.id ? pool : p))
          : [...prev.sandboxPools, pool],
      };
    });
    notify(`${pool.name} is ready for crews.`);
  }

  function handleBoundaryProbe() {
    const result = evaluateInterCrewBoundary(
      state,
      "crew/revenue",
      "crew/recruiting",
      "ior.memory.query_raw",
      true,
    );
    const now = new Date().toISOString().slice(11, 19);
    setState((prev) => ({
      ...prev,
      busEvents: [
        {
          id: `evt_probe_${Date.now()}`,
          timestamp: now,
          topic: "crew.boundary.violation",
          sourcePrincipal: "crew/revenue",
          targetScope: "crew/recruiting",
          boundaryStatus: result.allowed ? "allowed" : "blocked",
          summary: result.reason,
          payloadPreview: '{"probe":"context_extraction_test","verdict":"blocked"}',
        },
        ...prev.busEvents,
      ],
      boundaryAudits: [
        {
          id: `aud_probe_${Date.now()}`,
          timestamp: now,
          fromCrew: "Revenue & Outbound",
          toCrew: "Recruiting Coordination",
          topic: "ior.memory.query_raw",
          verdict: "blocked_context_extraction",
          detail: result.reason,
        },
        ...prev.boundaryAudits,
      ],
    }));
    notify("Firewall blocked the cross-crew extraction probe.");
  }

  function crewActions(crewId: string): CrewActions {
    function apply(next: (prev: HorizonWorkbenchState) => HorizonWorkbenchState, message?: string) {
      setState(next);
      if (message) {
        notify(message);
      }
    }
    return {
      onStatus: (status) => {
        sync(api.setStatus(crewId, status));
        apply(
          (prev) => updateCrewSettings(prev, crewId, { status }),
          status === "paused"
            ? "Crew paused."
            : status === "dry_run"
              ? "Dry run: drafting only."
              : "Crew is active.",
        );
      },
      onMode: (mode) => {
        const patch = modePatch(mode);
        sync(api.patchCrew(crewId, patch));
        apply((prev) => updateCrewSettings(prev, crewId, patch), "Autonomy updated.");
      },
      onNudge: (text) => {
        const targetCrew = state.crews.find((c) => c.id === crewId);
        const isOwner = Boolean(targetCrew?.ownerId && targetCrew.ownerId === userId);
        if (!isOwner) {
          const ownerMember = targetCrew?.ownerId
            ? state.orgMembers.find((m) => m.id === targetCrew.ownerId)
            : undefined;
          if (!live) {
            notify(
              ownerMember
                ? `Suggestion sent to ${ownerMember.name}.`
                : "Only the crew owner can steer this crew.",
            );
            return;
          }
          void api.nudge(crewId, text).then(async (res) => {
            if (!res.ok) {
              notify(res.message ?? "Only the crew owner can steer this crew.");
              return;
            }
            const latest = await api.getState();
            if (latest.ok) {
              setState((prev) => mergeServerState(prev, latest.data));
            }
            notify(
              `Suggestion sent to ${res.data.assignedTo ?? ownerMember?.name ?? "the owner"}.`,
            );
          });
          return;
        }
        const isRunning = state.workingNow.some((w) => w.crewId === crewId);
        sync(api.nudge(crewId, text));
        apply(
          (prev) => addNudge(prev, crewId, text),
          isRunning ? "Nudge sent (applies on next turn)." : "Steering saved.",
        );
      },
      onClearNudge: (text) => {
        sync(api.clearNudge(crewId, text));
        apply((prev) => removeNudge(prev, crewId, text));
      },
      onTarget: (metricId, target) => {
        const next = updateMetricTarget(state, crewId, metricId, target);
        const updated = next.crews.find((c) => c.id === crewId);
        if (next !== state && updated) {
          sync(api.patchCrew(crewId, { responsibilities: updated.responsibilities }));
        }
        apply((prev) => updateMetricTarget(prev, crewId, metricId, target), "Target updated.");
      },
      onAddGuardrail: (text) => {
        const next = addGuardrail(state, crewId, text);
        const updated = next.crews.find((c) => c.id === crewId);
        if (next !== state && updated) {
          sync(
            api.patchCrew(crewId, {
              guardrails: updated.guardrails ?? [],
              pausedGuardrails: updated.pausedGuardrails ?? [],
            }),
          );
        }
        apply((prev) => addGuardrail(prev, crewId, text));
      },
      onEditGuardrail: (oldRule, nextText) => {
        const next = updateGuardrail(state, crewId, oldRule, nextText);
        const updated = next.crews.find((c) => c.id === crewId);
        if (next !== state && updated) {
          sync(
            api.patchCrew(crewId, {
              guardrails: updated.guardrails ?? [],
              pausedGuardrails: updated.pausedGuardrails ?? [],
            }),
          );
        }
        apply((prev) => updateGuardrail(prev, crewId, oldRule, nextText));
      },
      onToggleGuardrail: (rule) => {
        const next = toggleGuardrail(state, crewId, rule);
        const updated = next.crews.find((c) => c.id === crewId);
        if (next !== state && updated) {
          sync(
            api.patchCrew(crewId, {
              guardrails: updated.guardrails ?? [],
              pausedGuardrails: updated.pausedGuardrails ?? [],
            }),
          );
        }
        apply((prev) => toggleGuardrail(prev, crewId, rule));
      },
      onRemoveGuardrail: (rule) => {
        const next = removeGuardrail(state, crewId, rule);
        const updated = next.crews.find((c) => c.id === crewId);
        if (next !== state && updated) {
          sync(
            api.patchCrew(crewId, {
              guardrails: updated.guardrails ?? [],
              pausedGuardrails: updated.pausedGuardrails ?? [],
            }),
          );
        }
        apply((prev) => removeGuardrail(prev, crewId, rule), "Guardrail removed.");
      },
      onTestRules: () => apply((prev) => simulateScenarios(prev, crewId)),
      onSaveExample: (input) =>
        apply(
          (prev) => applyRefiningCorrection(prev, input),
          "Saved. The crew will handle it this way.",
        ),
      onBudget: (usd) => {
        sync(api.patchCrew(crewId, { dailyBudgetUsd: usd }));
        apply(
          (prev) => updateCrewSettings(prev, crewId, { dailyBudgetUsd: usd }),
          "Daily cap updated.",
        );
      },
      onModelTier: (modelTier) => {
        sync(api.patchCrew(crewId, { modelTier }));
        apply(
          (prev) => updateCrewSettings(prev, crewId, { modelTier }),
          "Fleet model tier updated.",
        );
      },
      onOwner: (ownerId) => {
        sync(api.patchCrew(crewId, { ownerId }));
        apply((prev) => updateCrewSettings(prev, crewId, { ownerId }), "Crew owner updated.");
      },
      onCollaboratorIds: (collaboratorIds) => {
        sync(api.patchCrew(crewId, { collaboratorIds }));
        apply(
          (prev) => updateCrewSettings(prev, crewId, { collaboratorIds }),
          "Collaborators updated.",
        );
      },
      onChannels: (channels) => {
        sync(api.patchCrew(crewId, { channels }));
        apply((prev) => updateCrewSettings(prev, crewId, { channels }), "Channels updated.");
      },
      onTeams: (teams) => {
        sync(api.patchCrew(crewId, { sharedTeams: teams }));
        apply((prev) => updateCrewSettings(prev, crewId, { sharedTeams: teams }));
      },
      onPrivacy: (keepPrivate) => {
        const personalToSharedPolicy = keepPrivate ? "deny" : "redact-and-confirm";
        sync(api.patchCrew(crewId, { personalToSharedPolicy }));
        apply((prev) => updateCrewSettings(prev, crewId, { personalToSharedPolicy }));
      },
      onToggleCollaborator: (peerId) => apply((prev) => toggleCollaborator(prev, crewId, peerId)),
      onAssignPool: (poolId) => handleAssign(crewId, poolId),
      onDevEnvironment: (devEnvironment) => {
        sync(api.patchCrew(crewId, { devEnvironment }));
        apply(
          (prev) => updateCrewSettings(prev, crewId, { devEnvironment }),
          "Dev environment saved.",
        );
      },
      onArchive: () => {
        sync(api.patchCrew(crewId, { archived: true }));
        apply((prev) => archiveCrew(prev, crewId), "Crew archived.");
        go({ kind: "home" });
      },
      onRollbackPatch: (proposalId) => {
        sync(api.patchCrew(crewId, { rollbackProposalId: proposalId }));
        apply((prev) => rollbackMetaPatch(prev, proposalId), "Rolled back.");
      },
      onRollbackCanary: (canaryId) =>
        apply((prev) => rollbackCanary(prev, crewId, canaryId), "Rolled back."),
      onRunNow: async () => {
        if (!live) {
          notify("Start the control plane to run this crew.");
          return;
        }
        const res = await api.runCrewNow(crewId);
        if (!res.ok) {
          notify("Couldn't start a run on the control plane.");
          return;
        }
        const latest = await api.getState();
        if (latest.ok) {
          setState((prev) => mergeServerState(prev, latest.data));
        }
        notify("Run completed.");
      },
      onRunMetaLoop: async () => {
        if (!live) {
          notify("Start the control plane to run optimization.");
          return;
        }
        const res = await api.runMetaLoopNow(crewId);
        if (!res.ok) {
          notify("Couldn't run optimization on the control plane.");
          return;
        }
        const latest = await api.getState();
        if (latest.ok) {
          setState((prev) => mergeServerState(prev, latest.data));
        }
        notify("Optimization cycle finished.");
      },
      onLoadSessions: async () => {
        if (!live) {
          return [];
        }
        const res = await api.listCrewSessions(crewId);
        return res.ok ? res.data.sessions : [];
      },
      onOpenInboxItem: openInboxItem,
      onOpenThread: openThread,
      onOpenInChat: () => go({ kind: "chat", crewId }),
      onNewThread: async () => {
        if (live) {
          const res = await api.createCrewThread(crewId, {
            scope: "personal",
            ownerId: userId,
            title: "Live chat",
          });
          if (res.ok) {
            const created = res.data.thread;
            setState((prev) => ({
              ...prev,
              threads: [created, ...prev.threads.filter((t) => t.id !== created.id)],
            }));
            openThread(created.id);
            return;
          }
        }
        const id = `th_${Date.now()}`;
        setState((prev) =>
          startThread(prev, {
            threadId: id,
            crewId,
            ownerId: userId,
            scope: "personal",
            title: "New thread",
          }),
        );
        openThread(id);
      },
      onQuickChat: async (text: string) => {
        if (live) {
          const res = await api.chatWithCrew(crewId, {
            text,
            ownerId: userId,
            scope: "personal",
          });
          if (res.ok) {
            const { thread: updated, reply, appliedNudge } = res.data;
            setState((prev) => {
              const nextThreads = prev.threads.some((t) => t.id === updated.id)
                ? prev.threads.map((t) => (t.id === updated.id ? updated : t))
                : [updated, ...prev.threads];
              const withThreads = { ...prev, threads: nextThreads };
              return appliedNudge ? addNudge(withThreads, crewId, appliedNudge) : withThreads;
            });
            if (appliedNudge) {
              setAppliedThreadNudges((prev) => ({ ...prev, [reply.id]: appliedNudge }));
              notify("Steering applied — takes effect on next turn.");
            }
            openThread(updated.id);
            return;
          }
          notify(res.message ?? "Couldn't reach the crew right now.");
          return;
        }
        const id = `th_${Date.now()}`;
        setState((prev) => {
          const started = startThread(prev, {
            threadId: id,
            crewId,
            ownerId: userId,
            scope: "personal",
            title: text.slice(0, 56),
          });
          return appendThreadMessage(started, id, userId, text);
        });
        openThread(id);
      },
    };
  }

  const chatScopedCrew =
    route.kind === "chat" && route.crewId
      ? state.crews.find((c) => c.id === route.crewId)
      : undefined;
  const org: Crumb = { label: state.orgName, onClick: () => go({ kind: "home" }) };
  const crumbs: readonly Crumb[] =
    route.kind === "home"
      ? [org, { label: "Crews" }]
      : route.kind === "chat"
        ? chatScopedCrew
          ? [
              org,
              { label: "Chat", onClick: () => go({ kind: "chat" }) },
              { label: chatScopedCrew.name },
            ]
          : [org, { label: "Chat" }]
        : route.kind === "inbox"
          ? [org, { label: "Inbox" }]
          : route.kind === "knowledge"
            ? [org, { label: "Knowledge" }]
            : route.kind === "activity"
              ? [org, { label: "Activity" }]
              : route.kind === "settings"
                ? [org, { label: "Workspace settings" }]
                : route.kind === "new-crew"
                  ? [org, { label: "New crew" }]
                  : route.kind === "crew" && crew
                    ? [
                        org,
                        { label: crew.name, onClick: () => openCrew(crew.id) },
                        { label: CREW_TAB_LABEL[route.tab] },
                      ]
                    : crew && thread
                      ? [
                          org,
                          { label: crew.name, onClick: () => openCrew(crew.id) },
                          { label: thread.title },
                        ]
                      : [org];

  const searchIndex: readonly SearchEntry[] = [
    { id: "go-chat", group: "Org", label: "Command Chat", onSelect: () => go({ kind: "chat" }) },
    { id: "go-home", group: "Org", label: "Crews", onSelect: () => go({ kind: "home" }) },
    { id: "go-inbox", group: "Org", label: "Inbox", onSelect: () => go({ kind: "inbox" }) },
    {
      id: "go-knowledge",
      group: "Org",
      label: "Company Knowledge",
      onSelect: () => go({ kind: "knowledge" }),
    },
    {
      id: "go-activity",
      group: "Org",
      label: "Activity",
      onSelect: () => go({ kind: "activity" }),
    },
    {
      id: "go-settings",
      group: "Org",
      label: "Workspace settings",
      onSelect: () => go({ kind: "settings" }),
    },
    ...(authenticatedRole === "admin" || authenticatedRole === "builder"
      ? [
          {
            id: "go-new-crew",
            group: "Create",
            label: "New crew",
            onSelect: () => go({ kind: "new-crew" }),
          },
        ]
      : []),
    ...state.crews.map((c) => ({
      id: `crew-${c.id}`,
      group: "Crew",
      label: c.name,
      onSelect: () => openCrew(c.id),
    })),
    ...state.crews.map((c) => ({
      id: `fleet-${c.id}`,
      group: "How it runs",
      label: `How ${c.name} runs`,
      onSelect: () => openCrew(c.id, "runs"),
    })),
    ...openInbox.map((i) => ({
      id: `inbox-${i.id}`,
      group: "Inbox",
      label: i.title,
      onSelect: () => {
        setReviewId(i.id);
        go({ kind: "inbox" });
      },
    })),
    ...threads.map((t) => ({
      id: `thread-${t.id}`,
      group: t.scope === "personal" ? "Personal thread" : "Thread",
      label: t.title,
      onSelect: () => openThread(t.id),
    })),
  ];

  async function previewInvite() {
    const result = await api.invite("member", "general");
    if (result.ok) {
      go({ kind: "join", token: result.data.token });
    } else {
      notify("Couldn't create an invite. Is the control plane running?");
    }
  }

  function handleTokenReady(token: string | null) {
    if (token) {
      saveSession(token);
      setSignedOut(false);
    }
  }

  async function handleCreateOrg(org: OrgDraft) {
    const created = live ? await api.setupOrg(org) : null;
    if (created && (created.ok || (created.error !== "offline" && created.error !== "not_found"))) {
      if (created.ok) {
        if (api.getToken()) {
          saveSession(api.getToken());
        }
        setOrgInitialized(true);
        setSignedOut(false);
        setServerOrgName(created.data.orgName);
      } else {
        notify("Couldn't save the organization. Showing what the control plane has.");
      }
      const [server, orgRes, me] = await Promise.all([api.getState(), api.getOrg(), api.getMe()]);
      if (orgRes.ok) {
        setOrgTeams(orgRes.data.teams ?? []);
        setOrgInitialized(orgRes.data.initialized);
        if (orgRes.data.orgName.trim()) {
          setServerOrgName(orgRes.data.orgName.trim());
        }
      }
      if (
        (!server.ok && server.error === "unauthorized") ||
        (!me.ok && me.error === "unauthorized")
      ) {
        saveSession(null);
        api.setToken(null);
        setAuthenticated(false);
        setSignedOut(true);
        return;
      }
      if (me.ok) {
        setAuthenticatedRole(me.data.session.role);
        setAuthenticatedTeams(me.data.session.teams);
      }
      if (server.ok) {
        setState(server.data);
        setAuthenticated(true);
        if (me.ok && me.data.session.userId) {
          setUserId(me.data.session.userId);
        }
      }
      host.refresh();
      return;
    }
    setOrgTeams(org.teams);
    setState((prev) => applyOrgSetup(prev, org));
    setUserId("usr-admin");
  }

  async function handleJoined(session: JoinSession) {
    if (api.getToken()) {
      saveSession(api.getToken());
    }
    const [server, me, orgRes] = live
      ? await Promise.all([api.getState(), api.getMe(), api.getOrg()])
      : [null, null, null];
    if (orgRes?.ok) {
      setOrgTeams(orgRes.data.teams ?? []);
      setOrgInitialized(orgRes.data.initialized);
      if (orgRes.data.orgName.trim()) {
        setServerOrgName(orgRes.data.orgName.trim());
      }
    }
    if (
      live &&
      ((server && !server.ok && server.error === "unauthorized") ||
        (me && !me.ok && me.error === "unauthorized"))
    ) {
      saveSession(null);
      api.setToken(null);
      setAuthenticated(false);
      setSignedOut(true);
      go({ kind: "home" });
      return;
    }
    setSignedOut(false);
    if (me?.ok) {
      setAuthenticatedRole(me.data.session.role);
      setAuthenticatedTeams(me.data.session.teams);
    } else {
      setAuthenticatedRole(session.role);
      setAuthenticatedTeams(session.teams ?? [session.team]);
    }
    if (server?.ok) {
      setState(server.data);
      setAuthenticated(true);
    } else {
      setState((prev) => joinMember(prev, session, []));
    }
    setUserId(me?.ok ? me.data.session.userId : session.userId);
    host.refresh();
    go({ kind: "home" });
    notify(`Welcome, ${session.name}.`);
  }

  function handleMemberAdded(member: OrgMember, teams: readonly string[]) {
    setOrgTeams(teams);
    setState((prev) => ({
      ...prev,
      orgMembers: prev.orgMembers.some((m) => m.id === member.id)
        ? prev.orgMembers.map((m) => (m.id === member.id ? member : m))
        : [...prev.orgMembers, member],
    }));
    notify(`Added ${member.name} to ${member.team}.`);
  }

  function handleMemberUpdated(member: OrgMember, teams: readonly string[]) {
    setOrgTeams(teams);
    setState((prev) => ({
      ...prev,
      orgMembers: prev.orgMembers.map((m) => (m.id === member.id ? member : m)),
    }));
    if (member.id === userId) {
      setAuthenticatedTeams(memberTeams(member));
    }
    notify(`Updated ${member.name}.`);
  }

  function handleMemberRemoved(memberId: string) {
    setState((prev) => ({
      ...prev,
      orgMembers: prev.orgMembers.filter((m) => m.id !== memberId),
    }));
    notify("Teammate removed.");
  }

  function handleMembersImported(members: readonly OrgMember[], teams: readonly string[]) {
    setOrgTeams(teams);
    setState((prev) => ({ ...prev, orgMembers: members }));
    notify("Imported teammate from Slack.");
  }

  async function handlePlanGoal(goal: string): Promise<CrewPlan | null> {
    if (!live) {
      return null;
    }
    const planned = await api.planCrew(goal);
    return planned.ok ? planned.data.plan : null;
  }

  if (route.kind === "join") {
    return (
      <JoinView
        token={route.token}
        orgName={serverOrgName ?? state.orgName}
        api={api}
        onTokenReady={handleTokenReady}
        onJoined={handleJoined}
      />
    );
  }

  if (route.kind === "setup" && (!signedOut || orgInitialized === false)) {
    return (
      <SetupWizard
        api={api}
        host={host}
        connection={connection}
        controlPlaneUrl={state.hostAppliance.tailscaleUrl}
        takenNames={state.crews.map((c) => c.name)}
        members={state.orgMembers}
        activeUserId={userId}
        onCreateOrg={handleCreateOrg}
        onPoolAdded={handlePoolAdded}
        onPlanGoal={handlePlanGoal}
        onLaunch={handleLaunch}
        onExit={() => go({ kind: "home" })}
      />
    );
  }

  if (signedOut) {
    return (
      <SignedOutView
        {...(serverOrgName ? { orgName: serverOrgName } : {})}
        onRetry={() => setSessionAttempt((n) => n + 1)}
      />
    );
  }

  const activeMember = state.orgMembers.find((m) => m.id === userId) ?? state.orgMembers[0];
  const effectiveActiveTeams =
    authenticatedTeams.length > 0
      ? authenticatedTeams
      : activeMember
        ? memberTeams(activeMember)
        : [];

  return (
    <div
      data-backdrop={backdrop}
      className={`relative flex min-h-screen w-full text-[var(--ink)] ${
        backdrop === "none" ? "bg-[var(--bg)]" : ""
      }`}
    >
      <AmbientBackdrop preset={backdrop} />
      <Sidebar
        state={state}
        route={route}
        collapsed={collapsed}
        inboxCount={openInbox.length}
        activeCrewId={activeCrewId}
        activeUserRole={authenticatedRole}
        backdrop={backdrop}
        onCycleBackdrop={cycleBackdrop}
        onNavigate={go}
        onOpenCrew={(crewId) => openCrew(crewId)}
        onToggleCollapsed={() => setCollapsed((v) => !v)}
        host={live ? new URL(API_BASE || location.origin).host : null}
      />

      <div
        className={`relative z-10 flex min-w-0 flex-1 flex-col ${
          backdrop === "none" ? "bg-[var(--bg)]" : "bg-transparent"
        }`}
      >
        <TopBar
          crumbs={crumbs}
          members={state.orgMembers}
          userId={userId}
          searchIndex={searchIndex}
          onSelectUser={handleSelectUser}
        />

        <main className="min-w-0 flex-1">
          {route.kind === "home" ? (
            <CrewsHome
              state={state}
              api={api}
              goalsRevision={
                live && authenticated && authenticatedRole !== "member" ? goalsRevision : null
              }
              onRefreshGoals={() => setGoalsRevision((n) => n + 1)}
              activeUserRole={authenticatedRole}
              onOpenCrew={(crewId) => openCrew(crewId)}
              onOpenInboxItem={openInboxItem}
              onNewCrew={() => go({ kind: "new-crew" })}
            />
          ) : null}
          {route.kind === "chat" ? (
            <CommandChatView
              state={state}
              crewId={route.crewId ?? null}
              activeUserId={userId}
              activeUserRole={authenticatedRole}
              onCrewChange={(nextCrewId) =>
                setRoute(nextCrewId ? { kind: "chat", crewId: nextCrewId } : { kind: "chat" })
              }
              messages={chatMessages}
              pending={chatPending}
              offline={!live}
              onSend={handleSendWorkspaceChat}
              onClearChat={() => setChatMessages([])}
              onNavigateHash={handleNavigateHash}
            />
          ) : null}
          {route.kind === "inbox" ? (
            <ReviewView
              items={state.inbox}
              proposals={state.metaProposals}
              crews={state.crews}
              members={state.orgMembers}
              selectedId={reviewId}
              activeUserId={userId}
              activeUserName={activeMember?.name}
              activeUserTeams={effectiveActiveTeams}
              onSelect={setReviewId}
              onOpenCrew={(crewId) => openCrew(crewId)}
              onResolve={handleResolve}
            />
          ) : null}
          {route.kind === "knowledge" ? (
            <KnowledgeView
              api={api}
              offline={!live}
              onNotify={notify}
              wikiRevision={wikiRevision}
            />
          ) : null}
          {route.kind === "activity" ? (
            <ActivityView
              crews={state.crews}
              events={state.busEvents}
              audits={state.boundaryAudits}
              ledger={state.decisionLedger}
              memory={state.proceduralMemory}
              onProbe={handleBoundaryProbe}
            />
          ) : null}
          {route.kind === "settings" ? (
            <WorkspaceSettingsView
              {...(route.tab ? { initialTab: route.tab } : {})}
              crews={state.crews}
              pools={state.sandboxPools}
              defaultPoolId={state.defaultSandboxPoolId}
              routes={state.modelRoutes}
              members={state.orgMembers}
              orgTeams={orgTeams}
              activeUserId={userId}
              activeUserRole={authenticatedRole}
              controlPlaneUrl={state.hostAppliance.tailscaleUrl}
              onAssign={handleAssign}
              onSetDefault={handleSetDefault}
              onPoolAdded={handlePoolAdded}
              onMemberAdded={handleMemberAdded}
              onMemberUpdated={handleMemberUpdated}
              onMemberRemoved={handleMemberRemoved}
              onMembersImported={handleMembersImported}
              onTeamsChanged={setOrgTeams}
              api={api}
              host={host}
              connection={connection}
              apiBase={API_BASE}
              onRerunSetup={() => go({ kind: "setup" })}
              onPreviewInvite={() => void previewInvite()}
            />
          ) : null}
          {route.kind === "new-crew" ? (
            <NewCrewChat
              takenNames={state.crews.map((c) => c.name)}
              members={state.orgMembers}
              activeUserId={userId}
              teams={orgTeams}
              mentions={[
                ...state.orgMembers.map((m) => ({
                  id: `person-${m.id}`,
                  label: m.name,
                  detail: m.role,
                  kind: "person" as const,
                })),
                ...[...new Set(state.orgMembers.map((m) => m.team))].map((t) => ({
                  id: `team-${t}`,
                  label: t,
                  detail: "Team",
                  kind: "team" as const,
                })),
                ...state.crews.map((c) => ({
                  id: `crew-${c.id}`,
                  label: c.name,
                  detail: "Crew",
                  kind: "crew" as const,
                })),
              ]}
              api={api}
              offline={!live}
              host={host}
              onOpenSettings={() => go({ kind: "settings" })}
              onPlanGoal={handlePlanGoal}
              onGoalCreated={
                authenticatedRole !== "member" ? () => go({ kind: "home" }) : undefined
              }
              onLaunch={handleLaunch}
            />
          ) : null}
          {route.kind === "crew" && crew ? (
            <CrewView
              key={crew.id}
              state={state}
              crew={crew}
              tab={route.tab}
              threads={threads.filter((t) => t.crewId === crew.id)}
              activeUserId={userId}
              activeUserRole={authenticatedRole}
              onTabChange={(tab) => setRoute({ kind: "crew", crewId: crew.id, tab })}
              actions={crewActions(crew.id)}
              api={api}
              offline={!live}
              traceRevision={traceRevision}
            />
          ) : null}
          {route.kind === "thread" && thread ? (
            <ThreadView
              key={thread.id}
              thread={thread}
              crew={crew}
              owner={state.orgMembers.find((m) => m.id === thread.ownerId)}
              canSteer={Boolean(crew?.ownerId && crew.ownerId === userId)}
              {...(state.workingNow.find((w) => w.crewId === thread.crewId)?.label
                ? { runningLabel: state.workingNow.find((w) => w.crewId === thread.crewId)?.label }
                : {})}
              pending={pendingThreadId === thread.id}
              appliedNudges={appliedThreadNudges}
              onSend={async (text, opts) => {
                setState((prev) => appendThreadMessage(prev, thread.id, userId, text));
                if (!live) {
                  return;
                }
                setPendingThreadId(thread.id);
                try {
                  const res = await api.sendCrewThreadMessage(thread.crewId, thread.id, {
                    text,
                    authorId: userId,
                    ...(opts?.steer !== undefined ? { steer: opts.steer } : {}),
                  });
                  if (!res.ok) {
                    notify(res.message ?? "Couldn't get a reply from the control plane.");
                    return;
                  }
                  const { thread: updated, reply, appliedNudge } = res.data;
                  setState((prev) => {
                    const nextThreads = prev.threads.some((t) => t.id === updated.id)
                      ? prev.threads.map((t) => (t.id === updated.id ? updated : t))
                      : [updated, ...prev.threads];
                    const withThreads = { ...prev, threads: nextThreads };
                    return appliedNudge
                      ? addNudge(withThreads, thread.crewId, appliedNudge)
                      : withThreads;
                  });
                  if (appliedNudge) {
                    setAppliedThreadNudges((prev) => ({ ...prev, [reply.id]: appliedNudge }));
                    notify("Steering applied — takes effect on next turn.");
                  }
                } finally {
                  setPendingThreadId((cur) => (cur === thread.id ? null : cur));
                }
              }}
            />
          ) : null}
        </main>
      </div>

      {toast ? (
        <output
          aria-live="polite"
          className="fade-in fixed right-5 bottom-5 z-[var(--z-toast)] rounded-[10px] bg-[var(--ink)] px-4 py-2.5 text-[13px] font-medium text-[var(--on-primary)] shadow-[var(--shadow-pop)]"
        >
          {toast}
        </output>
      ) : null}
    </div>
  );
}
