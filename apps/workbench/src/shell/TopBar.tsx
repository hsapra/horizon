import { Search } from "lucide-react";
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
  readonly userName?: string;
  readonly searchIndex: readonly SearchEntry[];
}

export function TopBar(props: TopBarProps) {
  return (
    <header className="glass-topbar sticky top-0 z-[var(--z-sticky)] flex h-12 shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 sm:gap-4 sm:px-6">
      <nav aria-label="Breadcrumb" className="flex min-w-0 flex-1 items-center gap-1.5 text-[13px]">
        {props.crumbs.map((crumb, i) => {
          const last = i === props.crumbs.length - 1;
          const hideMobile = props.crumbs.length > 2 && i === 0;
          const hideSepMobile = props.crumbs.length > 2 && i === 1;
          return (
            <span
              key={`${crumb.label}-${i}`}
              className={`${hideMobile ? "hidden sm:flex" : "flex"} ${last ? "min-w-0" : "shrink-0"} items-center gap-1.5`}
            >
              {i > 0 ? (
                <span
                  aria-hidden="true"
                  className={`${hideSepMobile ? "hidden sm:inline" : ""} text-[var(--faint)]`}
                >
                  /
                </span>
              ) : null}
              {crumb.onClick && !last ? (
                <button
                  type="button"
                  onClick={crumb.onClick}
                  className="max-w-[140px] truncate text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)] sm:max-w-none"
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
        {props.userName && (
          <span
            className="hidden max-w-32 truncate text-[13px] text-[var(--ink-secondary)] sm:inline"
            title={props.userName}
          >
            {props.userName}
          </span>
        )}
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
