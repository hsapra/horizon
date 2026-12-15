import type { HorizonWorkbenchState } from "@horizon/core";
import { Activity, BookOpen, Inbox, PanelLeft, Plus, Settings } from "lucide-react";
import type { ReactNode } from "react";
import { Count } from "../components/Count";
import { CrewEmblem, crewStatusLabel } from "../components/CrewEmblem";
import { StatusDot } from "../components/StatusDot";
import type { Route } from "./route";

interface SidebarProps {
  readonly state: HorizonWorkbenchState;
  readonly route: Route;
  readonly collapsed: boolean;
  readonly inboxCount: number;
  readonly activeCrewId: string | null;
  readonly onNavigate: (route: Route) => void;
  readonly onOpenCrew: (crewId: string) => void;
  readonly onToggleCollapsed: () => void;
  readonly host: string | null;
}

const row =
  "flex w-full items-center gap-2.5 rounded-[7px] px-2 text-left text-[13px] transition-colors duration-150";
const idle = "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]";
const current = "bg-[var(--accent-soft)] text-[var(--accent-ink)]";

export function Sidebar(props: SidebarProps) {
  const { state, route, collapsed } = props;

  return (
    <aside
      aria-label="Workbench"
      className={`sticky top-0 flex h-screen shrink-0 flex-col border-r border-[var(--border)] bg-[var(--sidebar)] transition-[width] duration-200 ${
        collapsed ? "w-[52px]" : "w-[256px]"
      }`}
    >
      <div
        className={`flex h-11 items-center ${collapsed ? "justify-center" : "justify-between pr-2 pl-4"}`}
      >
        {collapsed ? null : (
          <button
            type="button"
            onClick={() => props.onNavigate({ kind: "home" })}
            className="text-[13px] font-semibold tracking-[-0.01em] transition-colors duration-150 hover:text-[var(--ink-secondary)]"
          >
            {state.orgName}
          </button>
        )}
        <SmallButton
          label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          onClick={props.onToggleCollapsed}
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
        </SmallButton>
      </div>

      <nav aria-label="Organization" className="space-y-px px-2">
        <NavRow
          collapsed={collapsed}
          active={route.kind === "inbox"}
          label="Inbox"
          icon={<Inbox className="h-4 w-4" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "inbox" })}
          trailing={props.inboxCount > 0 ? <Count value={props.inboxCount} /> : null}
        />
        <NavRow
          collapsed={collapsed}
          active={route.kind === "knowledge"}
          label="Knowledge"
          icon={<BookOpen className="h-4 w-4" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "knowledge" })}
        />
        <NavRow
          collapsed={collapsed}
          active={route.kind === "activity"}
          label="Activity"
          icon={<Activity className="h-4 w-4" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "activity" })}
        />
      </nav>

      <nav aria-label="Crews" className="mt-4 min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        <div
          className={`flex items-center ${collapsed ? "justify-center" : "justify-between pr-1"}`}
        >
          {collapsed ? (
            <SectionLabel collapsed>Crews</SectionLabel>
          ) : (
            <button
              type="button"
              aria-current={route.kind === "home" ? "page" : undefined}
              onClick={() => props.onNavigate({ kind: "home" })}
              className={`rounded-[6px] px-2 py-1 text-[12px] font-medium transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] ${
                route.kind === "home"
                  ? "bg-[var(--accent-soft)] text-[var(--accent-ink)]"
                  : "text-[var(--muted)]"
              }`}
            >
              Crews
            </button>
          )}
          {collapsed ? null : (
            <button
              type="button"
              onClick={() => props.onNavigate({ kind: "new-crew" })}
              className="flex h-6 items-center gap-1 rounded-[6px] px-1.5 text-[12px] text-[var(--ink-secondary)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} /> New crew
            </button>
          )}
        </div>
        <ul className="mt-1 space-y-px">
          {state.crews.map((crew) => {
            const status = crewStatusLabel(crew);
            const active = props.activeCrewId === crew.id;
            return (
              <li key={crew.id}>
                <button
                  type="button"
                  aria-current={active ? "page" : undefined}
                  title={collapsed ? `${crew.name} · ${status.label}` : undefined}
                  onClick={() => props.onOpenCrew(crew.id)}
                  className={`${row} ${collapsed ? "h-9 justify-center px-0" : "py-1.5"} ${active ? current : idle}`}
                >
                  <CrewEmblem crew={crew} size={collapsed ? 22 : 26} />
                  {collapsed ? null : (
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-[13px] text-[var(--ink)]">
                        {crew.name}
                      </span>
                      {status.tone === "live" ? null : (
                        <span className="block text-[11.5px] text-[var(--muted)]">
                          {status.label}
                        </span>
                      )}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
          {collapsed ? (
            <li>
              <button
                type="button"
                aria-label="New crew"
                onClick={() => props.onNavigate({ kind: "new-crew" })}
                className={`${row} h-9 justify-center px-0 ${idle}`}
              >
                <Plus className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </li>
          ) : null}
        </ul>
      </nav>

      <div className="border-t border-[var(--border)] p-2">
        <NavRow
          collapsed={collapsed}
          active={route.kind === "settings"}
          label="Workspace settings"
          icon={<Settings className="h-4 w-4" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "settings" })}
        />
        <div
          className={`flex h-7 items-center gap-2 ${collapsed ? "justify-center" : "px-2"}`}
          title={props.host ? `Connected to ${props.host}` : "Preview mode"}
        >
          <StatusDot tone={props.host ? "live" : "idle"} />
          {collapsed ? null : (
            <span
              className={`truncate text-[11.5px] text-[var(--muted)] ${props.host ? "font-mono-code" : ""}`}
            >
              {props.host ?? "Preview mode"}
            </span>
          )}
        </div>
      </div>
    </aside>
  );
}

function SectionLabel({
  collapsed,
  children,
}: { readonly collapsed: boolean; readonly children: ReactNode }) {
  if (collapsed) {
    return <div className="mx-auto my-1.5 h-px w-5 bg-[var(--border)]" />;
  }
  return <div className="px-2 py-1 text-[12px] font-medium text-[var(--muted)]">{children}</div>;
}

function NavRow({
  collapsed,
  active,
  label,
  icon,
  trailing,
  onClick,
}: {
  readonly collapsed: boolean;
  readonly active: boolean;
  readonly label: string;
  readonly icon: ReactNode;
  readonly trailing?: ReactNode;
  readonly onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-current={active ? "page" : undefined}
      aria-label={collapsed ? label : undefined}
      title={collapsed ? label : undefined}
      onClick={onClick}
      className={`${row} h-8 ${collapsed ? "justify-center px-0" : ""} ${active ? current : idle}`}
    >
      {icon}
      {collapsed ? null : <span className="flex-1 truncate">{label}</span>}
      {collapsed ? null : trailing}
    </button>
  );
}

function SmallButton({
  label,
  onClick,
  children,
}: {
  readonly label: string;
  readonly onClick: () => void;
  readonly children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
    >
      {children}
    </button>
  );
}
