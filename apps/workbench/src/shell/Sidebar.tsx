import {
  Activity,
  BookOpen,
  Image as ImageIcon,
  PanelLeft,
  Plus,
  Settings,
  Users,
} from "lucide-react";
import type { ReactNode } from "react";
import type { InviteRole } from "../api/controlPlane";
import { BACKDROP_OPTIONS, type BackdropPreset } from "../components/AmbientBackdrop";
import { HorizonLogo } from "../components/HorizonLogo";
import { StatusDot } from "../components/StatusDot";
import type { Route } from "./route";

interface SidebarProps {
  readonly route: Route;
  readonly collapsed: boolean;
  readonly activeUserRole?: InviteRole;
  readonly backdrop: BackdropPreset;
  readonly onCycleBackdrop: () => void;
  readonly onNavigate: (route: Route) => void;
  readonly onToggleCollapsed: () => void;
  readonly host: string | null;
}

const row =
  "flex w-full items-center gap-2.5 rounded-[7px] px-2 text-left text-[13px] transition-colors duration-150";
const idle = "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]";
const current = "bg-[var(--accent-soft)] text-[var(--accent-ink)] font-medium";

export function Sidebar(props: SidebarProps) {
  const { route, collapsed, backdrop, activeUserRole = "admin" } = props;
  const canCreateCrew = activeUserRole === "admin" || activeUserRole === "builder";
  const backdropMeta = BACKDROP_OPTIONS.find((o) => o.id === backdrop);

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

      <nav aria-label="Organization" className="flex-1 space-y-0.5 px-2">
        <NavRow
          collapsed={collapsed}
          active={route.kind === "home"}
          label="Crews"
          icon={<Users className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
          onClick={() => props.onNavigate({ kind: "home" })}
        />
        {canCreateCrew && (
          <NavRow
            collapsed={collapsed}
            active={route.kind === "new-crew"}
            label="New crew"
            icon={<Plus className="h-4 w-4 shrink-0" strokeWidth={1.75} />}
            onClick={() => props.onNavigate({ kind: "new-crew" })}
          />
        )}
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

function NavRow({
  collapsed,
  active,
  label,
  icon,
  onClick,
}: {
  readonly collapsed: boolean;
  readonly active: boolean;
  readonly label: string;
  readonly icon: ReactNode;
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
