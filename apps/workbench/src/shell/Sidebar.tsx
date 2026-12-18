import { type Goal, crewAccessLevel } from "@horizon/core";
import {
  Activity,
  BookOpen,
  Image as ImageIcon,
  Inbox,
  MessageSquare,
  PanelLeft,
  Plus,
  Settings,
  Target,
} from "lucide-react";
import type { ReactNode } from "react";
import type { InviteRole } from "../api/controlPlane";
import { BACKDROP_OPTIONS, type BackdropPreset } from "../components/AmbientBackdrop";
import { Count } from "../components/Count";
import { HorizonLogo } from "../components/HorizonLogo";
import { StatusDot } from "../components/StatusDot";
import type { GoalViewer } from "../views/home/GoalCard";
import type { Route } from "./route";

interface SidebarProps {
  readonly route: Route;
  readonly collapsed: boolean;
  readonly goals: readonly Goal[];
  readonly viewer: GoalViewer;
  readonly inboxCount: number;
  readonly activeCrewId: string | null;
  readonly activeUserRole?: InviteRole;
  readonly backdrop: BackdropPreset;
  readonly onCycleBackdrop: () => void;
  readonly onNavigate: (route: Route) => void;
  readonly onOpenCrew: (goalId: string) => void;
  readonly onToggleCollapsed: () => void;
  readonly host: string | null;
}

const row =
  "flex w-full items-center gap-2.5 rounded-[7px] px-2 text-left text-[13px] transition-colors duration-150";
const idle = "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]";
const current = "bg-[var(--accent-soft)] text-[var(--accent-ink)] font-medium";

function sidebarGoalStatus(
  goal: Goal,
): { readonly label: string; readonly danger?: boolean } | null {
  if (goal.blocker) return { label: "Blocked", danger: true };
  if (goal.state === "draft") return { label: "Draft" };
  if (goal.state === "paused") return { label: "Paused" };
  if (goal.state === "cancelling") return { label: "Stopping" };
  if (goal.state === "active") {
    if (goal.health === "guard_breached") return { label: "Guard breached", danger: true };
    if (goal.health === "at_risk") return { label: "At risk" };
  }
  return null;
}

export function Sidebar(props: SidebarProps) {
  const { route, collapsed, goals, viewer, backdrop, activeUserRole = "admin" } = props;
  const canCreateCrew = activeUserRole === "admin" || activeUserRole === "builder";
  const backdropMeta = BACKDROP_OPTIONS.find((o) => o.id === backdrop);
  const openGoals = goals.filter(
    (goal) => goal.state !== "closed" && crewAccessLevel(goal, viewer) !== "none",
  );

  return (
    <aside
      aria-label="Workbench"
      className={`glass-sidebar sticky top-0 z-10 flex h-screen shrink-0 flex-col border-r border-[var(--border-chrome)] transition-[width] duration-200 ${
        collapsed ? "w-[56px]" : "w-[252px]"
      }`}
    >
      <div
        className={`flex h-12 items-center ${collapsed ? "justify-center" : "justify-between pr-2 pl-3"}`}
      >
        {collapsed ? (
          <button
            type="button"
            aria-label="Expand sidebar"
            title="Expand sidebar"
            onClick={props.onToggleCollapsed}
            className="pressable flex h-8 w-8 items-center justify-center rounded-[8px] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
          >
            <HorizonLogo size={22} />
          </button>
        ) : (
          <>
            <button
              type="button"
              onClick={() => props.onNavigate({ kind: "home" })}
              className="pressable flex min-w-0 items-center gap-2 rounded-[7px] px-1 py-1 transition-colors duration-150 hover:bg-[var(--surface-hover)]"
            >
              <HorizonLogo size={22} />
              <span className="truncate text-[13.5px] font-semibold tracking-[-0.015em] text-[var(--ink)]">
                Horizon
              </span>
            </button>
            <SmallButton label="Collapse sidebar" onClick={props.onToggleCollapsed}>
              <PanelLeft className="h-4 w-4" strokeWidth={1.75} />
            </SmallButton>
          </>
        )}
      </div>

      <nav aria-label="Organization" className="space-y-0.5 px-2">
        <NavRow
          collapsed={collapsed}
          active={route.kind === "chat"}
          label="Chat"
          icon={<MessageSquare className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "chat" })}
          trailing={
            <kbd className="font-mono-code rounded-[4px] border border-[var(--border-chrome)] px-1 text-[10px] text-[var(--muted)]">
              ⌘J
            </kbd>
          }
        />
        <NavRow
          collapsed={collapsed}
          active={route.kind === "inbox"}
          label="Inbox"
          icon={<Inbox className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "inbox" })}
          trailing={props.inboxCount > 0 ? <Count value={props.inboxCount} /> : null}
        />
        <NavRow
          collapsed={collapsed}
          active={route.kind === "knowledge"}
          label="Knowledge"
          icon={<BookOpen className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "knowledge" })}
        />
        <NavRow
          collapsed={collapsed}
          active={route.kind === "activity"}
          label="Activity"
          icon={<Activity className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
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
          {collapsed || !canCreateCrew ? null : (
            <button
              type="button"
              aria-current={route.kind === "new-crew" ? "page" : undefined}
              onClick={() => props.onNavigate({ kind: "new-crew" })}
              className={`pressable flex h-6 items-center gap-1 rounded-[6px] px-1.5 text-[12px] transition-colors duration-150 ${
                route.kind === "new-crew"
                  ? current
                  : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
              }`}
            >
              <Plus className="h-3.5 w-3.5" strokeWidth={2} /> New crew
            </button>
          )}
        </div>
        <ul className="mt-1 space-y-0.5">
          {openGoals.map((goal) => {
            const status = sidebarGoalStatus(goal);
            const active = props.activeCrewId === goal.id;
            return (
              <li key={goal.id}>
                <button
                  type="button"
                  aria-current={active ? "page" : undefined}
                  aria-label={collapsed ? goal.objective : undefined}
                  title={
                    collapsed && status ? `${goal.objective} · ${status.label}` : goal.objective
                  }
                  onClick={() => props.onOpenCrew(goal.id)}
                  className={`${row} ${collapsed ? "h-9 justify-center px-0" : "py-1.5"} ${active ? current : idle}`}
                >
                  {collapsed ? (
                    <span
                      aria-hidden="true"
                      className="inline-flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-[6px] border border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--ink-secondary)]"
                    >
                      <Target className="h-3 w-3" strokeWidth={1.75} />
                    </span>
                  ) : (
                    <span className="min-w-0 flex-1">
                      <span
                        className={`block truncate text-[13px] ${
                          active
                            ? "font-medium text-[var(--accent-ink)]"
                            : "font-normal text-[var(--ink)]"
                        }`}
                      >
                        {goal.objective}
                      </span>
                      {status ? (
                        <span
                          className={`block truncate text-[11.5px] font-normal ${
                            status.danger ? "text-[var(--danger)]" : "text-[var(--muted)]"
                          }`}
                        >
                          {status.label}
                        </span>
                      ) : null}
                    </span>
                  )}
                </button>
              </li>
            );
          })}
          {collapsed && canCreateCrew ? (
            <li>
              <button
                type="button"
                aria-label="New crew"
                title="New crew"
                onClick={() => props.onNavigate({ kind: "new-crew" })}
                className={`${row} h-9 justify-center px-0 ${route.kind === "new-crew" ? current : idle}`}
              >
                <Plus className="h-4 w-4" strokeWidth={1.75} />
              </button>
            </li>
          ) : null}
        </ul>
      </nav>

      <div className="space-y-0.5 border-t border-[var(--border-chrome)] p-2">
        <NavRow
          collapsed={collapsed}
          active={route.kind === "settings"}
          label="Workspace settings"
          icon={<Settings className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "settings" })}
        />
        <div
          className={`flex h-7 items-center ${collapsed ? "justify-center" : "justify-between gap-2 px-2"}`}
        >
          <div
            className="flex min-w-0 items-center gap-2"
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
          {collapsed ? null : (
            <button
              type="button"
              aria-label={`Canvas backdrop: ${backdropMeta?.label ?? "Coastal Sea"}. Click to switch`}
              title={`Backdrop: ${backdropMeta?.label ?? "Coastal Sea"} (click to switch)`}
              onClick={props.onCycleBackdrop}
              className="pressable inline-flex h-6 shrink-0 items-center gap-1 rounded-[6px] px-1.5 text-[11px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            >
              <ImageIcon aria-hidden="true" className="h-3 w-3 shrink-0" strokeWidth={1.75} />
              <span className="whitespace-nowrap">{backdropMeta?.shortLabel ?? "Sea"}</span>
            </button>
          )}
        </div>
      </div>
    </aside>
  );
}

function SectionLabel({
  collapsed,
  children,
}: {
  readonly collapsed: boolean;
  readonly children: ReactNode;
}) {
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
      className="pressable flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
    >
      {children}
    </button>
  );
}
