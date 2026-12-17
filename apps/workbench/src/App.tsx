import {
  type CrewPlan,
  type HorizonWorkbenchState,
  type InboxResolutionInput,
  type LaunchCrewInput,
  type OrgMember,
  type SandboxPool,
  addGuardrail,
  addNudge,
  appendThreadMessage,
  applyRefiningCorrection,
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
  updateGuardrail,
  visibleThreads,
} from "@horizon/core";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  API_BASE,
  type CrewPatch,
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
import {
  type Connection,
  type OrgDraft,
  applyOrgSetup,
  joinMember,
  reconcileUserId,
} from "./views/onboarding/setupFlow";
import { WorkspaceSettingsView } from "./views/settings/WorkspaceSettingsView";

const SESSION_KEY = "horizon.session";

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
    }
  } catch {
    // Storage can be unavailable in private windows; the session then lasts for this tab.
  }
}

export function App() {
  const [state, setState] = useState<HorizonWorkbenchState>(() => createInitialWorkbenchState());
  const [route, setRoute] = useState<Route>(() => routeFromHash(location.hash) ?? { kind: "home" });
  const [userId, setUserId] = useState("usr-1");
  const [orgTeams, setOrgTeams] = useState<readonly string[]>([]);
  const [authenticatedRole, setAuthenticatedRole] = useState<InviteRole>("admin");
  const [authenticatedTeams, setAuthenticatedTeams] = useState<readonly string[]>([]);
  const [reviewId, setReviewId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const [connection, setConnection] = useState<Connection>("probing");
  const [wikiRevision, setWikiRevision] = useState(0);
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
    client.setToken(readSession());
    return client;
  }, []);
  const live = connection === "live";
  const [workspaceSession, setWorkspaceSession] = useState<string | null>();
  const requestId = useRef(0);
  const applied = useRef<{ id: number; state: HorizonWorkbenchState } | null>(null);
  const refreshState = useCallback(async () => {
    const id = ++requestId.current;
    const token = api.getToken();
    const snapshot = await api.getState();
    // A delayed snapshot must never undo a newer save or cross a session change.
    if (token !== api.getToken()) return;
    if (applied.current && id < applied.current.id) return applied.current.state;
    if (!snapshot.ok) return;
    applied.current = { id, state: snapshot.data };
    setState((prev) => mergeServerState(prev, snapshot.data));
    return snapshot.data;
  }, [api]);

  useEffect(() => {
    setUserId((id) => reconcileUserId(state.orgMembers, id));
  }, [state.orgMembers]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const found = await api.probe();
      const [hydrated, org, me] = found
        ? await Promise.all([api.getState(), api.getOrg(), api.getMe()])
        : [null, null, null];
      if (cancelled) {
        return;
      }
      setConnection(found ? "live" : "offline");
      if (org?.ok) {
        setOrgTeams(org.data.teams);
        if (!org.data.initialized) {
          setRoute((prev) => (prev.kind === "join" ? prev : { kind: "setup" }));
        }
      }
      if (me?.ok) {
        setAuthenticatedRole(me.data.session.role);
        setAuthenticatedTeams(me.data.session.teams);
      }
      if (hydrated?.ok) {
        setState(hydrated.data);
        if (me?.ok && me.data.session.userId) {
          setUserId(me.data.session.userId);
        }
        setWorkspaceSession(api.getToken());
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api]);

  useEffect(() => {
    if (workspaceSession === undefined || workspaceSession !== api.getToken()) return;
    return api.subscribe((evt) => {
      if (workspaceSession !== api.getToken()) return;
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
      void refreshState();
    });
  }, [api, refreshState, workspaceSession]);

  useEffect(() => {
    const onHash = () => {
      const next = routeFromHash(location.hash);
      if (next) {
        setRoute(next);
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const hash = hashForRoute(route);
    if (location.hash !== hash) {
      history.replaceState(null, "", hash || location.pathname);
    }
  }, [route]);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "j") {
        if (route.kind === "setup" || route.kind === "join") {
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
  }, [route.kind]);

  function sync(request: () => Promise<{ readonly ok: boolean; readonly message?: string }>) {
    if (live) {
      void request().then((r) => {
        if (!r.ok) {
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
        await refreshState();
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

  async function handleLaunch(input: Omit<LaunchCrewInput, "crewId" | "ownerId">) {
    if (!live || workspaceSession === undefined) {
      return "Connect to the control plane to launch this crew.";
    }
    const slug = input.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    const base = `crew/${slug || "new"}`;
    const crewId = state.crews.some((c) => c.id === base) ? `${base}-${Date.now()}` : base;
    const effectiveOwnerId = input.plan.ownerId ?? userId;
    const next = launchCrew(state, { crewId, ownerId: effectiveOwnerId, ...input });
    const created = next.crews.find((c) => c.id === crewId);
    if (!created || next === state) return "Review the charter before launching this crew.";
    const result = await api.createCrew(created, {
      artifacts: next.artifacts.filter((a) => a.crewId === crewId),
      scenarios: next.refiningScenarios.filter((s) => s.crewId === crewId),
    });
    if (!result.ok)
      return result.message ?? "Couldn’t create this crew. Check your access and retry.";
    if (result.data.crew?.id !== crewId)
      return "Couldn’t confirm creation. Reload before retrying.";
    const latest = await refreshState();
    go({ kind: "home" });
    notify(
      latest?.crews.some((c) => c.id === crewId)
        ? `${result.data.crew.name} created.`
        : "Crew created. Reload to see the latest state.",
    );
    return undefined;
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
        (r.error === "forbidden"
          ? "You don't have permission to resolve this item."
          : "Couldn't save to the control plane.");
      notify(errMsg);
      return { ok: false, error: errMsg };
    }
    const latest = await refreshState();
    if (!latest) {
      notify("Decision saved. Reload to see the latest state.");
      return { ok: true };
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

  async function saveSettings(crewId: string, patch: CrewPatch, message?: string) {
    if (!live) {
      notify("Connect to the control plane to save crew settings.");
      return false;
    }
    const result =
      patch.status && Object.keys(patch).length === 1
        ? await api.setStatus(crewId, patch.status)
        : await api.patchCrew(crewId, patch);
    if (!result.ok) {
      notify(result.message ?? "Couldn’t save crew settings. Check your access and retry.");
      return false;
    }
    const latest = await refreshState();
    const saved = latest?.crews.find((c) => c.id === crewId);
    const target = patch.responsibilities?.[0]?.metrics[0];
    if (
      !latest ||
      (patch.archived ? !!saved : !saved) ||
      (patch.status && saved?.status !== patch.status) ||
      (patch.autonomy && saved?.autonomy !== patch.autonomy) ||
      (patch.dailyBudgetUsd !== undefined && saved?.dailyBudgetUsd !== patch.dailyBudgetUsd) ||
      (patch.sandboxPoolId && saved?.sandboxPoolId !== patch.sandboxPoolId) ||
      (target &&
        !saved?.responsibilities.some((r) =>
          r.metrics.some((m) => m.id === target.id && m.target === target.target),
        ))
    ) {
      notify("Couldn’t confirm the change. Reload to check the latest settings.");
      return false;
    }
    if (message) notify(message);
    return true;
  }

  function handleAssign(crewId: string, poolId: string) {
    const moved = state.crews.find((c) => c.id === crewId);
    const pool = state.sandboxPools.find((p) => p.id === poolId);
    if (moved && pool && moved.sandboxPoolId !== poolId) {
      void saveSettings(
        crewId,
        { sandboxPoolId: poolId },
        `${moved.name} assigned to ${pool.name}.`,
      );
    }
  }

  async function handleSetDefault(poolId: string) {
    if (!live) {
      notify("Connect to the control plane to change the default sandbox.");
      return;
    }
    const result = await api.setDefaultSandbox(poolId);
    if (!result.ok || (await refreshState())?.defaultSandboxPoolId !== poolId) {
      notify("Couldn’t confirm the default sandbox. Reload to check the latest settings.");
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
      onStatus: (status) => saveSettings(crewId, { status }),
      onMode: (mode) => saveSettings(crewId, modePatch(mode)),
      onNudge: (text) => {
        const isRunning = state.workingNow.some((w) => w.crewId === crewId);
        sync(() => api.nudge(crewId, text));
        apply(
          (prev) => addNudge(prev, crewId, text),
          isRunning ? "Nudge sent — applies on next turn." : "Steering saved.",
        );
      },
      onClearNudge: (text) => {
        sync(() => api.clearNudge(crewId, text));
        apply((prev) => removeNudge(prev, crewId, text));
      },
      onTarget: (metricId, target) => {
        const responsibility = state.crews
          .find((c) => c.id === crewId)
          ?.responsibilities.find((r) => r.metrics.some((m) => m.id === metricId));
        const metric = responsibility?.metrics.find((m) => m.id === metricId);
        if (!responsibility || !metric || !target.trim() || metric.target === target.trim()) return;
        void saveSettings(
          crewId,
          {
            responsibilities: [
              { ...responsibility, metrics: [{ ...metric, target: target.trim() }] },
            ],
          },
          "Target updated.",
        );
      },
      onAddGuardrail: (text) => {
        const next = addGuardrail(state, crewId, text);
        const updated = next.crews.find((c) => c.id === crewId);
        if (next !== state && updated) {
          sync(() =>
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
          sync(() =>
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
          sync(() =>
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
          sync(() =>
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
      onBudget: (dailyBudgetUsd) => saveSettings(crewId, { dailyBudgetUsd }),
      onModelTier: (modelTier) => saveSettings(crewId, { modelTier }),
      onOwner: (ownerId) => saveSettings(crewId, { ownerId }),
      onCollaboratorIds: (collaboratorIds) => saveSettings(crewId, { collaboratorIds }),
      onChannels: (channels) => saveSettings(crewId, { channels }),
      onTeams: (sharedTeams) => saveSettings(crewId, { sharedTeams }),
      onPrivacy: (keepPrivate) =>
        saveSettings(crewId, {
          personalToSharedPolicy: keepPrivate ? "deny" : "redact-and-confirm",
        }),
      onToggleCollaborator: (peerId) => apply((prev) => toggleCollaborator(prev, crewId, peerId)),
      onAssignPool: (poolId) => handleAssign(crewId, poolId),
      onDevEnvironment: (devEnvironment) =>
        saveSettings(crewId, { devEnvironment }, "Dev environment saved."),
      onArchive: async () => {
        if (await saveSettings(crewId, { archived: true }, "Crew archived.")) go({ kind: "home" });
      },
      onRollbackPatch: async (proposalId) => {
        if (!live) {
          apply((prev) => rollbackMetaPatch(prev, proposalId), "Rolled back in the local preview.");
          return;
        }
        const result = await api.patchCrew(crewId, { rollbackProposalId: proposalId });
        if (!result.ok) {
          notify(
            result.message ??
              (result.error === "conflict"
                ? "Rollback unavailable for this version."
                : "Couldn’t roll back this change."),
          );
          return;
        }
        const snapshot = await refreshState();
        notify(snapshot ? "Rolled back." : "Rolled back. Reload to see the current version.");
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
        await refreshState();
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
        await refreshState();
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
    {
      id: "go-new-crew",
      group: "Create",
      label: "New crew",
      onSelect: () => go({ kind: "new-crew" }),
    },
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

  async function handleCreateOrg(org: OrgDraft) {
    const created = live ? await api.setupOrg(org) : null;
    if (created && (created.ok || (created.error !== "offline" && created.error !== "not_found"))) {
      if (created.ok) {
        saveSession(api.getToken());
      } else {
        notify("Couldn't save the organization. Showing what the control plane has.");
      }
      const [server, orgRes, me] = await Promise.all([api.getState(), api.getOrg(), api.getMe()]);
      if (orgRes.ok) {
        setOrgTeams(orgRes.data.teams);
      }
      if (me.ok) {
        setAuthenticatedRole(me.data.session.role);
        setAuthenticatedTeams(me.data.session.teams);
      }
      setWorkspaceSession(server.ok ? api.getToken() : undefined);
      if (server.ok) {
        setState(server.data);
        if (me.ok && me.data.session.userId) {
          setUserId(me.data.session.userId);
        }
      }
      return;
    }
    setOrgTeams(org.teams);
    setState((prev) => applyOrgSetup(prev, org));
    setUserId("usr-admin");
  }

  async function handleJoined(session: JoinSession) {
    saveSession(api.getToken());
    const [server, me, orgRes] = live
      ? await Promise.all([api.getState(), api.getMe(), api.getOrg()])
      : [null, null, null];
    if (orgRes?.ok) {
      setOrgTeams(orgRes.data.teams);
    }
    if (me?.ok) {
      setAuthenticatedRole(me.data.session.role);
      setAuthenticatedTeams(me.data.session.teams);
    } else {
      setAuthenticatedRole(session.role);
      setAuthenticatedTeams(session.teams ?? [session.team]);
    }
    setWorkspaceSession(server?.ok ? api.getToken() : undefined);
    if (server?.ok) {
      setState(server.data);
    } else if (!live) {
      setState((prev) => joinMember(prev, session, []));
    }
    setUserId(me?.ok ? me.data.session.userId : session.userId);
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

  if (connection === "probing") return <main className="p-6">Loading workspace…</main>;

  if (route.kind === "setup") {
    return (
      <SetupWizard
        api={api}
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

  if (route.kind === "join") {
    return (
      <JoinView
        token={route.token}
        orgName={state.orgName}
        api={api}
        onTokenReady={saveSession}
        onJoined={handleJoined}
      />
    );
  }

  if (live && (workspaceSession === undefined || workspaceSession !== api.getToken())) {
    return (
      <main className="p-6">
        <p role="alert">Couldn’t load this workspace. Reload or open your invite link.</p>
        <button type="button" className="mt-3 underline" onClick={() => location.reload()}>
          Reload
        </button>
      </main>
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

        <main className="flex-1">
          {route.kind === "home" ? (
            <CrewsHome
              state={state}
              onOpenCrew={(crewId) => openCrew(crewId)}
              onOpenInboxItem={openInboxItem}
              onNewCrew={() => go({ kind: "new-crew" })}
            />
          ) : null}
          {route.kind === "chat" ? (
            <CommandChatView
              state={state}
              crewId={route.crewId ?? null}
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
              selectedId={reviewId}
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
              onOpenSettings={() => go({ kind: "settings" })}
              onPlanGoal={handlePlanGoal}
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
              onTabChange={(tab) => setRoute({ kind: "crew", crewId: crew.id, tab })}
              actions={crewActions(crew.id)}
              api={api}
              offline={!live}
              canViewDesktop={authenticatedRole === "admin"}
              traceRevision={traceRevision}
            />
          ) : null}
          {route.kind === "thread" && thread ? (
            <ThreadView
              key={thread.id}
              thread={thread}
              crew={crew}
              owner={state.orgMembers.find((m) => m.id === thread.ownerId)}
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
