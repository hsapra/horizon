import type { OrgMember } from "@horizon/core";
import { Check, ChevronDown, Search } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useDismiss } from "../components/useDismiss";

export interface SearchEntry {
  readonly id: string;
  readonly group: string;
  readonly label: string;
  readonly onSelect: () => void;
}

export interface Crumb {
  readonly label: string;
  readonly onClick?: () => void;
}

interface TopBarProps {
  readonly crumbs: readonly Crumb[];
  readonly members: readonly OrgMember[];
  readonly userId: string;
  readonly searchIndex: readonly SearchEntry[];
  readonly onSelectUser: (userId: string) => void;
}

export function TopBar(props: TopBarProps) {
  return (
    <header className="glass-topbar sticky top-0 z-[var(--z-sticky)] flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 sm:gap-4 sm:px-6">
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px]">
        {props.crumbs.map((crumb, i) => {
          const last = i === props.crumbs.length - 1;
          return (
            <span key={`${crumb.label}-${i}`} className="flex min-w-0 items-center gap-1.5">
              {i > 0 ? (
                <span aria-hidden="true" className="text-[var(--faint)]">
                  /
                </span>
              ) : null}
              {crumb.onClick && !last ? (
                <button
                  type="button"
                  onClick={crumb.onClick}
                  className="truncate text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)]"
                >
                  {crumb.label}
                </button>
              ) : (
                <span
                  aria-current={last ? "page" : undefined}
                  className={`truncate ${last ? "font-medium text-[var(--ink)]" : "text-[var(--muted)]"}`}
                >
                  {crumb.label}
                </span>
              )}
            </span>
          );
        })}
      </nav>
      <div className="flex shrink-0 items-center gap-1.5 sm:gap-3">
        <SearchBox entries={props.searchIndex} />
        <UserMenu members={props.members} userId={props.userId} onSelect={props.onSelectUser} />
      </div>
    </header>
  );
}

function SearchBox({ entries }: { readonly entries: readonly SearchEntry[] }) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [cursor, setCursor] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);

  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        inputRef.current?.focus();
        setOpen(true);
      }
    }
    document.addEventListener("keydown", handleKey);
    return () => document.removeEventListener("keydown", handleKey);
  }, []);

  const needle = query.trim().toLowerCase();
  const results = (
    needle ? entries.filter((e) => e.label.toLowerCase().includes(needle)) : entries
  ).slice(0, 8);

  function choose(entry: SearchEntry | undefined) {
    if (!entry) {
      return;
    }
    entry.onSelect();
    setQuery("");
    setOpen(false);
    inputRef.current?.blur();
  }

  return (
    <div ref={ref} className="relative">
      <label className="glass-panel flex h-7 w-[112px] items-center gap-1.5 rounded-[8px] border border-[var(--border-chrome)] px-2 text-[12.5px] focus-within:border-[var(--border-strong)] sm:w-[220px] sm:gap-2 sm:px-2.5">
        <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
        <input
          ref={inputRef}
          value={query}
          onFocus={() => setOpen(true)}
          onChange={(e) => {
            setQuery(e.target.value);
            setCursor(0);
            setOpen(true);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") {
              e.preventDefault();
              setCursor((c) => Math.min(c + 1, results.length - 1));
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              setCursor((c) => Math.max(c - 1, 0));
            } else if (e.key === "Enter") {
              choose(results[cursor]);
            }
          }}
          placeholder="Search"
          aria-label="Search workbench"
          className="min-w-0 flex-1 bg-transparent outline-none placeholder:text-[var(--muted)]"
        />
        <kbd className="font-mono-code hidden rounded-[4px] border border-[var(--border)] px-1 text-[10.5px] text-[var(--muted)] sm:inline">
          ⌘K
        </kbd>
      </label>
      {open && results.length > 0 ? (
        <div
          aria-label="Search results"
          className="fade-in absolute top-9 right-0 z-[var(--z-dropdown)] w-[min(360px,calc(100vw-72px))] rounded-[10px] border border-[var(--border)] bg-[var(--bg)] p-1 shadow-[var(--shadow-pop)]"
        >
          {results.map((entry, index) => (
            <button
              key={entry.id}
              type="button"
              aria-current={index === cursor ? "true" : undefined}
              onMouseEnter={() => setCursor(index)}
              onClick={() => choose(entry)}
              className={`flex w-full items-center justify-between gap-3 rounded-[7px] px-2.5 py-1.5 text-left text-[13px] ${
                index === cursor ? "bg-[var(--surface-hover)]" : ""
              }`}
            >
              <span className="truncate text-[var(--ink)]">{entry.label}</span>
              <span className="shrink-0 text-[11.5px] text-[var(--muted)]">{entry.group}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function UserMenu({
  members,
  userId,
  onSelect,
}: {
  readonly members: readonly OrgMember[];
  readonly userId: string;
  readonly onSelect: (userId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(ref, open, close);
  const current = members.find((m) => m.id === userId);

  return (
    <div ref={ref} className="relative">
      <button
        type="button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={`Signed in as ${current?.name ?? "unknown"}. Switch sub-session`}
        onClick={() => setOpen((v) => !v)}
        className="pressable flex h-7 max-w-[116px] items-center gap-1 rounded-[7px] px-1.5 hover:bg-[var(--surface-hover)] sm:max-w-none sm:gap-1.5 sm:px-2"
      >
        <span className="truncate text-[13px] whitespace-nowrap text-[var(--ink-secondary)]">
          {current?.name}
        </span>
        <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
      </button>
      {open ? (
        <div
          aria-label="Sub-session"
          className="fade-in absolute top-9 right-0 z-[var(--z-dropdown)] w-[min(320px,calc(100vw-72px))] rounded-[10px] border border-[var(--border)] bg-[var(--bg)] p-1 shadow-[var(--shadow-pop)]"
        >
          <div className="px-2.5 pt-1.5 pb-1 text-[11.5px] text-[var(--muted)]">
            Active sub-session and personal connectors
          </div>
          {members.map((member) => {
            const selected = member.id === userId;
            return (
              <button
                key={member.id}
                type="button"
                aria-pressed={selected}
                onClick={() => {
                  onSelect(member.id);
                  setOpen(false);
                }}
                className="flex w-full items-start gap-2.5 rounded-[7px] px-2.5 py-2 text-left hover:bg-[var(--surface-hover)]"
              >
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-[var(--ink)]">{member.name}</div>
                  <div className="truncate text-[12px] text-[var(--muted)]">
                    {member.role}
                    {member.personalConnectors.length > 0
                      ? ` · ${member.personalConnectors.join(", ")}`
                      : " · no personal connectors"}
                  </div>
                </div>
                {selected ? <Check className="mt-0.5 h-4 w-4 text-[var(--ink)]" /> : null}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}
