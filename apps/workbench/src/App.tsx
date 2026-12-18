import { type Goal, type HorizonWorkbenchState, crewAccessLevel } from "@horizon/core";
import { getDesktopBridge } from "@horizon/desktop";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  API_BASE,
  type AuthenticatedSession,
  type Org,
  type WireBusEvent,
  createControlPlane,
} from "./api/controlPlane";
import {
  AmbientBackdrop,
  BACKDROP_OPTIONS,
  useBackdropPreference,
} from "./components/AmbientBackdrop";
import { Button } from "./components/Button";
import { Sidebar } from "./shell/Sidebar";
import { type Crumb, TopBar } from "./shell/TopBar";
import { type Route, hashForRoute, routeFromHash } from "./shell/route";
import { KnowledgeView } from "./views/KnowledgeView";
import { ActivityView } from "./views/activity/ActivityView";
import { type ChatEntry, ChatView } from "./views/chat/ChatView";
import { CrewPage } from "./views/home/CrewPage";
import { CrewsHome } from "./views/home/CrewsHome";
import type { GoalViewer } from "./views/home/GoalCard";
import { NewGoal } from "./views/home/NewGoal";
import { InboxView } from "./views/inbox/InboxView";
import { inboxItems } from "./views/inbox/inboxItems";
import { JoinView } from "./views/onboarding/JoinView";
import { SetupWizard } from "./views/onboarding/SetupWizard";
import { SignedOutView } from "./views/onboarding/SignedOutView";
import type { Connection, OrgDraft } from "./views/onboarding/setupFlow";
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

const titles = {
  chat: "Chat",
  inbox: "Inbox",
  home: "Crews",
  "new-crew": "New crew",
  knowledge: "Knowledge",
  activity: "Activity",
  settings: "Workspace settings",
} as const;

export function App() {
  const [state, setState] = useState<HorizonWorkbenchState | null>(null);
  const [session, setSession] = useState<AuthenticatedSession | null>(null);
  const [org, setOrg] = useState<Org | null>(null);
  const [events, setEvents] = useState<readonly WireBusEvent[]>([]);
  const [goals, setGoals] = useState<readonly Goal[] | null>(null);
  const [goalsFailed, setGoalsFailed] = useState(false);
  const [chatMessages, setChatMessages] = useState<readonly ChatEntry[]>([]);
  const [route, setRoute] = useState<Route>(() => routeFromHash(location.hash) ?? { kind: "home" });
  const [sessionAttempt, setSessionAttempt] = useState(0);
  const [signedOut, setSignedOut] = useState(false);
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
  const [backdrop, setBackdrop] = useBackdropPreference();
  const goalsRequestId = useRef(0);
  const lastUserId = useRef<string | null>(null);
  const api = useMemo(() => {
    const client = createControlPlane();
    client.setToken(consumeSigninHash() ?? readSession());
    return client;
  }, []);

  const host = useHostInfo(
    api,
    route.kind === "settings" || route.kind === "setup" ? connection : "offline",
    !!session,
  );

  const sessionUserId = session?.userId ?? null;

  useEffect(() => {
    if (lastUserId.current !== sessionUserId) {
      lastUserId.current = sessionUserId;
      goalsRequestId.current += 1;
      setGoals(null);
      setGoalsFailed(false);
      setChatMessages([]);
    }
  }, [sessionUserId]);

  useEffect(() => {
    if (!sessionUserId || connection !== "live") return;
    void goalsRevision;
    const requestId = ++goalsRequestId.current;
    const token = api.getToken();
    let cancelled = false;
    void api.listGoals().then((result) => {
      if (cancelled || requestId !== goalsRequestId.current || token !== api.getToken()) return;
      setGoalsFailed(!result.ok);
      if (result.ok) setGoals(result.data);
    });
    return () => {
      cancelled = true;
    };
  }, [api, sessionUserId, connection, goalsRevision]);

  useEffect(() => {
    if (!session) return;
    api.setOnUnauthorized(() => {
      goalsRequestId.current += 1;
      saveSession(null);
      setSession(null);
      setState(null);
      setEvents([]);
      setGoals(null);
      setGoalsFailed(false);
      setChatMessages([]);
      setSignedOut(true);
    });
    const close = api.subscribe((event) => {
      setEvents((previous) => [event, ...previous.slice(0, 99)]);
      if (event.topic === "goal.updated") setGoalsRevision((n) => n + 1);
      if (event.topic === "wiki.page.updated") setWikiRevision((n) => n + 1);
    });
    return () => {
      api.setOnUnauthorized(null);
      close();
    };
  }, [api, session]);

  useEffect(() => {
    let cancelled = false;
    if (sessionAttempt > 0) {
      goalsRequestId.current += 1;
      setConnection("probing");
      setSession(null);
      setState(null);
      setEvents([]);
      setGoals(null);
      setGoalsFailed(false);
      setChatMessages([]);
      setSignedOut(false);
    }
    void (async () => {
      const desktop = getDesktopBridge();
      const [found, desktopToken] = await Promise.all([
        api.probe(),
        desktop?.getSessionToken().catch(() => null),
      ]);
      if (cancelled) return;
      if (!found) {
        setConnection("offline");
        return;
      }
      if (!api.getToken() && desktopToken) api.setToken(desktopToken);
      async function load() {
        const organization = await api.getOrg();
        if (!organization.ok || !organization.data.initialized) return organization;
        const [server, me] = await Promise.all([api.getState(), api.getMe()]);
        if (!server.ok) return server;
        if (!me.ok) return me;
        if (!cancelled) {
          setState(server.data);
          setSession(me.data.session);
          saveSession(api.getToken());
        }
        return organization;
      }
      let result = await load();
      if (cancelled) return;
      if (
        !result.ok &&
        result.error === "unauthorized" &&
        desktopToken &&
        api.getToken() !== desktopToken
      ) {
        api.setToken(desktopToken);
        result = await load();
        if (cancelled) return;
      }
      if (!result.ok) {
        if (result.error === "unauthorized") {
          goalsRequestId.current += 1;
          api.setToken(null);
          saveSession(null);
          setGoals(null);
          setGoalsFailed(false);
          setChatMessages([]);
          setSignedOut(true);
        } else setConnection("offline");
        return;
      }
      setOrg(result.data);
      if (!result.data.initialized)
        setRoute((prev) => (prev.kind === "join" ? prev : { kind: "setup" }));
      setConnection("live");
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
        if (!session || signedOut || route.kind === "setup" || route.kind === "join") {
          return;
        }
        event.preventDefault();
        setRoute({ kind: "chat" });
        window.scrollTo({ top: 0 });
      }
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, [route.kind, session, signedOut]);

  const viewer = useMemo<GoalViewer | null>(
    () =>
      session
        ? {
            userId: session.userId,
            name: session.name,
            teams: session.teams,
            role: session.role,
          }
        : null,
    [session],
  );

  const readableGoals = useMemo<readonly Goal[] | null>(
    () =>
      goals && viewer ? goals.filter((goal) => crewAccessLevel(goal, viewer) !== "none") : goals,
    [goals, viewer],
  );

  const inboxCount = useMemo(() => {
    if (!readableGoals || !viewer) return 0;
    return inboxItems(readableGoals, viewer).filter(
      (item) => item.kind === "approval" || item.kind === "blocked",
    ).length;
  }, [readableGoals, viewer]);

  function notify(message: string) {
    setToast(message);
    window.setTimeout(() => setToast((current) => (current === message ? null : current)), 3200);
  }

  function go(next: Route) {
    setRoute(next);
    window.scrollTo({ top: 0 });
  }

  function openCrew(goalId: string) {
    go({ kind: "crew", goalId });
  }

  function refreshGoals() {
    setGoalsRevision((n) => n + 1);
  }

  function cycleBackdrop() {
    const idx = BACKDROP_OPTIONS.findIndex((o) => o.id === backdrop);
    const next = BACKDROP_OPTIONS[(idx + 1) % BACKDROP_OPTIONS.length];
    if (next) {
      setBackdrop(next.id);
    }
  }

  async function previewInvite() {
    const result = await api.invite("member", "general");
    if (result.ok) {
      go({ kind: "join", token: result.data.token });
    } else {
      notify("Couldn't create an invite. Is the control plane running?");
    }
  }

  async function refreshWorkspace() {
    const token = api.getToken();
    const [server, organization] = await Promise.all([api.getState(), api.getOrg()]);
    if (token !== api.getToken()) return;
    if (server.ok && organization.ok) {
      setState(server.data);
      setOrg(organization.data);
      setGoalsRevision((n) => n + 1);
    } else if (!state) setSessionAttempt((n) => n + 1);
    else notify("Couldn’t refresh workspace settings.");
  }

  async function createOrg(input: OrgDraft) {
    const created = await api.setupOrg(input);
    if (!created.ok) return created.message ?? "Couldn’t create the organization. Please retry.";
    saveSession(api.getToken());
    const me = await api.getMe();
    if (!me.ok) {
      setSessionAttempt((n) => n + 1);
      return "Couldn’t sign in.";
    }
    setSession(me.data.session);
    await refreshWorkspace();
    return null;
  }

  const home = () => go({ kind: "home" });
  const retry = () => setSessionAttempt((n) => n + 1);
  if (route.kind === "join")
    return (
      <JoinView
        key={route.token}
        token={route.token}
        orgName={org?.orgName ?? "Horizon"}
        api={api}
        onTokenReady={(token) => {
          goalsRequestId.current += 1;
          saveSession(token);
          setSession(null);
          setState(null);
          setEvents([]);
          setGoals(null);
          setGoalsFailed(false);
          setChatMessages([]);
        }}
        onJoined={() => {
          retry();
          home();
        }}
      />
    );
  if (signedOut)
    return <SignedOutView {...(org?.orgName ? { orgName: org.orgName } : {})} onRetry={retry} />;
  const url = state?.hostAppliance.tailscaleUrl || API_BASE || location.origin;
  if (
    connection === "live" &&
    org &&
    (!org.initialized || (route.kind === "setup" && session?.role === "admin"))
  ) {
    return (
      <SetupWizard
        api={api}
        host={host}
        connection={connection}
        controlPlaneUrl={url}
        session={session}
        organization={org}
        onCreateOrg={createOrg}
        onPoolAdded={refreshWorkspace}
        onExit={home}
      />
    );
  }
  if (!state || !session || !viewer || connection !== "live") {
    return (
      <main className="mx-auto max-w-xl px-6 py-16 text-center">
        {connection === "offline" ? (
          <>
            <p role="alert" className="mb-4">
              Couldn’t load the Horizon workspace.
            </p>
            <Button onClick={retry}>Retry</Button>
          </>
        ) : (
          <output>Connecting to Horizon…</output>
        )}
      </main>
    );
  }
  const page =
    route.kind === "setup" || (route.kind === "new-crew" && session.role === "member")
      ? ({ kind: "home" } as const)
      : route;
  const activeCrew =
    page.kind === "crew" ? (readableGoals?.find((goal) => goal.id === page.goalId) ?? null) : null;
  const searchIndex = [
    ...Object.entries(titles)
      .filter(([id]) => id !== "new-crew" || session.role !== "member")
      .map(([id, label]) => ({
        id,
        group: "Workspace",
        label,
        onSelect: () => go({ kind: id as keyof typeof titles }),
      })),
    ...(readableGoals ?? []).map((goal) => ({
      id: `crew-${goal.id}`,
      group: "Crew",
      label: goal.objective,
      onSelect: () => openCrew(goal.id),
    })),
  ];
  const crumbs: readonly Crumb[] =
    page.kind === "crew"
      ? [
          { label: org?.orgName || state.orgName, onClick: home },
          { label: "Crews", onClick: home },
          {
            label: activeCrew
              ? activeCrew.objective
              : readableGoals === null
                ? "Crew"
                : "Crew not found",
          },
        ]
      : [{ label: org?.orgName || state.orgName, onClick: home }, { label: titles[page.kind] }];
  return (
    <div
      data-backdrop={backdrop}
      className={`relative flex min-h-screen w-full text-[var(--ink)] ${backdrop === "none" ? "bg-[var(--bg)]" : ""}`}
    >
      <AmbientBackdrop preset={backdrop} />
      <Sidebar
        route={page}
        collapsed={collapsed}
        goals={readableGoals ?? []}
        viewer={viewer}
        inboxCount={inboxCount}
        activeCrewId={page.kind === "crew" ? page.goalId : null}
        activeUserRole={session.role}
        backdrop={backdrop}
        onCycleBackdrop={cycleBackdrop}
        onNavigate={go}
        onOpenCrew={openCrew}
        onToggleCollapsed={() => setCollapsed((v) => !v)}
        host={new URL(API_BASE || location.origin, location.origin).host}
      />
      <div className="relative z-10 flex min-w-0 flex-1 flex-col">
        <TopBar crumbs={crumbs} searchIndex={searchIndex} userName={session.name} />
        <main className="min-w-0 flex-1">
          {page.kind === "home" && (
            <CrewsHome
              goals={readableGoals}
              failed={goalsFailed}
              api={api}
              onRefreshGoals={refreshGoals}
              viewer={viewer}
              members={state.orgMembers}
              orgTeams={org?.teams ?? []}
              onNewCrew={() => go({ kind: "new-crew" })}
            />
          )}
          {page.kind === "crew" && (
            <CrewPage
              goalId={page.goalId}
              goals={readableGoals}
              failed={goalsFailed}
              api={api}
              viewer={viewer}
              members={state.orgMembers}
              orgTeams={org?.teams ?? []}
              onRefreshGoals={refreshGoals}
              onBack={home}
            />
          )}
          {page.kind === "chat" && (
            <ChatView
              goals={readableGoals ?? []}
              api={api}
              viewer={viewer}
              messages={chatMessages}
              onMessagesChange={setChatMessages}
              onRefresh={refreshGoals}
              onOpenCrew={openCrew}
            />
          )}
          {page.kind === "inbox" && (
            <InboxView
              goals={readableGoals ?? []}
              api={api}
              viewer={viewer}
              members={state.orgMembers}
              onRefresh={refreshGoals}
              onOpenCrew={openCrew}
            />
          )}
          {page.kind === "new-crew" && (
            <NewGoal
              api={api}
              ownerId={session.userId}
              members={state.orgMembers}
              orgTeams={org?.teams ?? []}
              onCreated={() => {
                refreshGoals();
                home();
              }}
              onCancel={home}
            />
          )}
          {page.kind === "knowledge" && (
            <KnowledgeView
              api={api}
              offline={false}
              onNotify={notify}
              wikiRevision={wikiRevision}
            />
          )}
          {page.kind === "activity" && <ActivityView events={events} />}
          {page.kind === "settings" && (
            <WorkspaceSettingsView
              {...(page.tab ? { initialTab: page.tab } : {})}
              pools={state.sandboxPools}
              defaultPoolId={state.defaultSandboxPoolId}
              members={state.orgMembers}
              orgTeams={org?.teams ?? []}
              slackTeams={org?.slackTeams ?? []}
              activeUserId={session.userId}
              activeUserRole={session.role}
              controlPlaneUrl={url}
              onSetDefault={async (id) => {
                const result = await api.setDefaultSandbox(id);
                if (result.ok) await refreshWorkspace();
                else notify(result.message ?? "Couldn’t update the default sandbox.");
              }}
              onPoolAdded={refreshWorkspace}
              onMemberAdded={refreshWorkspace}
              onMemberUpdated={refreshWorkspace}
              onMemberRemoved={refreshWorkspace}
              onMembersImported={refreshWorkspace}
              onTeamsChanged={refreshWorkspace}
              api={api}
              host={host}
              connection={connection}
              apiBase={API_BASE}
              onRerunSetup={() => go({ kind: "setup" })}
              onPreviewInvite={previewInvite}
            />
          )}
        </main>
      </div>
      {toast && (
        <output className="fixed inset-x-4 bottom-6 z-50 mx-auto w-fit rounded-lg bg-[var(--primary)] px-4 py-2 text-[13px] text-[var(--primary-ink)]">
          {toast}
        </output>
      )}
    </div>
  );
}
