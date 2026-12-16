export type CrewTab = "live" | "controls" | "runs";
export type SettingsTab = "sandboxes" | "models" | "access";

export type Route =
  | { readonly kind: "home" }
  | { readonly kind: "chat"; readonly crewId?: string }
  | { readonly kind: "inbox" }
  | { readonly kind: "knowledge" }
  | { readonly kind: "activity" }
  | { readonly kind: "settings"; readonly tab?: SettingsTab }
  | { readonly kind: "new-crew" }
  | { readonly kind: "crew"; readonly crewId: string; readonly tab: CrewTab }
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "setup" }
  | { readonly kind: "join"; readonly token: string };

function isCrewTab(raw: string | undefined): raw is CrewTab {
  return raw === "live" || raw === "controls" || raw === "runs";
}

function isSettingsTab(raw: string | undefined): raw is SettingsTab {
  return raw === "sandboxes" || raw === "models" || raw === "access";
}

export function routeFromHash(hash: string): Route | null {
  if (hash === "#setup") {
    return { kind: "setup" };
  }
  const token = /^#join\/(.+)$/.exec(hash)?.[1];
  if (token) {
    return { kind: "join", token: decodeURIComponent(token) };
  }
  if (hash === "#home") {
    return { kind: "home" };
  }
  if (hash === "#chat") {
    return { kind: "chat" };
  }
  const chatCrew = /^#chat\/(.+)$/.exec(hash)?.[1];
  if (chatCrew) {
    return { kind: "chat", crewId: decodeURIComponent(chatCrew) };
  }
  if (hash === "#inbox") {
    return { kind: "inbox" };
  }
  if (hash === "#knowledge") {
    return { kind: "knowledge" };
  }
  if (hash === "#activity") {
    return { kind: "activity" };
  }
  if (hash === "#new-crew") {
    return { kind: "new-crew" };
  }
  if (hash === "#settings") {
    return { kind: "settings" };
  }
  const settingsTab = /^#settings\/([^/]+)$/.exec(hash)?.[1];
  if (isSettingsTab(settingsTab)) {
    return { kind: "settings", tab: settingsTab };
  }
  const crewMatch = /^#crew\/(.+)$/.exec(hash)?.[1];
  if (crewMatch) {
    const parts = crewMatch.split("/");
    const last = parts.at(-1);
    if (parts.length > 1 && isCrewTab(last)) {
      const crewId = decodeURIComponent(parts.slice(0, -1).join("/"));
      return crewId ? { kind: "crew", crewId, tab: last } : null;
    }
    const crewId = decodeURIComponent(crewMatch);
    return crewId ? { kind: "crew", crewId, tab: "live" } : null;
  }
  return null;
}

export function hashForRoute(route: Route): string {
  if (route.kind === "setup") {
    return "#setup";
  }
  if (route.kind === "join") {
    return `#join/${encodeURIComponent(route.token)}`;
  }
  if (route.kind === "chat") {
    return route.crewId ? `#chat/${encodeURIComponent(route.crewId)}` : "#chat";
  }
  if (route.kind === "inbox") {
    return "#inbox";
  }
  if (route.kind === "knowledge") {
    return "#knowledge";
  }
  if (route.kind === "activity") {
    return "#activity";
  }
  if (route.kind === "new-crew") {
    return "#new-crew";
  }
  if (route.kind === "settings") {
    return route.tab ? `#settings/${route.tab}` : "#settings";
  }
  if (route.kind === "crew") {
    return `#crew/${encodeURIComponent(route.crewId)}/${route.tab}`;
  }
  return "";
}

export const CREW_TAB_LABEL: Record<CrewTab, string> = {
  live: "Live",
  controls: "Guardrails & Controls",
  runs: "How it runs",
};
