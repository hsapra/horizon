export type CrewTab = "live" | "controls" | "runs";

export type Route =
  | { readonly kind: "home" }
  | { readonly kind: "inbox" }
  | { readonly kind: "knowledge" }
  | { readonly kind: "activity" }
  | { readonly kind: "settings" }
  | { readonly kind: "new-crew" }
  | { readonly kind: "crew"; readonly crewId: string; readonly tab: CrewTab }
  | { readonly kind: "thread"; readonly threadId: string }
  | { readonly kind: "setup" }
  | { readonly kind: "join"; readonly token: string };

export function routeFromHash(hash: string): Route | null {
  if (hash === "#setup") {
    return { kind: "setup" };
  }
  const token = /^#join\/(.+)$/.exec(hash)?.[1];
  return token ? { kind: "join", token: decodeURIComponent(token) } : null;
}

export function hashForRoute(route: Route): string {
  if (route.kind === "setup") {
    return "#setup";
  }
  return route.kind === "join" ? `#join/${encodeURIComponent(route.token)}` : "";
}

export const CREW_TAB_LABEL: Record<CrewTab, string> = {
  live: "Live",
  controls: "Guardrails & Controls",
  runs: "How it runs",
};
