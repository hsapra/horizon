export type SettingsTab = "sandboxes" | "models" | "access";

export type Route =
  | { readonly kind: "home" }
  | { readonly kind: "chat" }
  | { readonly kind: "inbox" }
  | { readonly kind: "knowledge" }
  | { readonly kind: "activity" }
  | { readonly kind: "settings"; readonly tab?: SettingsTab }
  | { readonly kind: "new-crew" }
  | { readonly kind: "crew"; readonly goalId: string }
  | { readonly kind: "setup" }
  | { readonly kind: "join"; readonly token: string };

export function routeFromHash(hash: string): Route | null {
  const page = hash.slice(1);
  if (
    page === "setup" ||
    page === "home" ||
    page === "chat" ||
    page === "inbox" ||
    page === "knowledge" ||
    page === "activity" ||
    page === "new-crew" ||
    page === "settings"
  )
    return { kind: page };
  const goalId = /^#crew\/([^/]+)$/.exec(hash)?.[1];
  if (goalId) {
    try {
      const decoded = decodeURIComponent(goalId);
      return decoded ? { kind: "crew", goalId: decoded } : null;
    } catch {
      return null;
    }
  }
  const token = /^#join\/(.+)$/.exec(hash)?.[1];
  if (token) {
    try {
      return { kind: "join", token: decodeURIComponent(token) };
    } catch {
      return null;
    }
  }
  const tab = /^#settings\/([^/]+)$/.exec(hash)?.[1];
  return tab === "sandboxes" || tab === "models" || tab === "access"
    ? { kind: "settings", tab }
    : null;
}

export function hashForRoute(route: Route): string {
  if (route.kind === "home") return "";
  if (route.kind === "crew") return `#crew/${encodeURIComponent(route.goalId)}`;
  if (route.kind === "join") return `#join/${encodeURIComponent(route.token)}`;
  if (route.kind === "settings" && route.tab) return `#settings/${route.tab}`;
  return `#${route.kind}`;
}
