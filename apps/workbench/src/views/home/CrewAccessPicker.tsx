import {
  type CrewAudience,
  type OrgMember,
  memberTeams,
  normalizeCrewAudience,
  teamSlug,
} from "@horizon/core";
import { Search, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Button } from "../../components/Button";
import { useDismiss } from "../../components/useDismiss";
import { INPUT } from "../shared/Rows";

type EntryKind = "everyone" | "team" | "person";
type EntryLevel = "read" | "steer";

interface AccessEntry {
  readonly key: string;
  readonly kind: EntryKind;
  readonly value: string;
  readonly label: string;
  readonly detail: string;
  readonly level: EntryLevel;
}

type Candidate = Omit<AccessEntry, "level">;

export function hasSharedAudience(
  viewers: CrewAudience | undefined,
  editors: CrewAudience | undefined,
  ownerId?: string,
): boolean {
  return Boolean(
    normalizeCrewAudience(viewers, ownerId) || normalizeCrewAudience(editors, ownerId),
  );
}

function toEntries(
  viewers: CrewAudience | undefined,
  editors: CrewAudience | undefined,
  members: readonly OrgMember[],
  ownerId?: string,
): readonly AccessEntry[] {
  const out: AccessEntry[] = [];
  const seen = new Set<string>();
  const push = (entry: AccessEntry) => {
    if (seen.has(entry.key)) return;
    seen.add(entry.key);
    out.push(entry);
  };

  if (editors?.everyone) {
    push({
      key: "everyone",
      kind: "everyone",
      value: "everyone",
      label: "Everyone",
      detail: "All workspace members",
      level: "steer",
    });
  } else if (viewers?.everyone) {
    push({
      key: "everyone",
      kind: "everyone",
      value: "everyone",
      label: "Everyone",
      detail: "All workspace members",
      level: "read",
    });
  }

  for (const [list, level] of [
    [editors?.teams, "steer"],
    [viewers?.teams, "read"],
  ] as const) {
    for (const raw of list ?? []) {
      const clean = raw.trim();
      const slug = teamSlug(clean);
      if (!clean || !slug) continue;
      push({
        key: `team:${slug}`,
        kind: "team",
        value: clean,
        label: clean,
        detail: "Team",
        level,
      });
    }
  }

  for (const [list, level] of [
    [editors?.memberIds, "steer"],
    [viewers?.memberIds, "read"],
  ] as const) {
    for (const raw of list ?? []) {
      const clean = raw.trim();
      if (!clean || clean === ownerId) continue;
      const member = members.find((m) => m.id === clean);
      const detail = member ? memberTeams(member).join(", ") || member.role : "Person";
      push({
        key: `person:${clean}`,
        kind: "person",
        value: clean,
        label: member ? member.name : "Teammate",
        detail,
        level,
      });
    }
  }

  return out;
}

function fromEntries(
  entries: readonly AccessEntry[],
  ownerId?: string,
): { readonly viewers: CrewAudience | undefined; readonly editors: CrewAudience | undefined } {
  let viewerEveryone = false;
  let editorEveryone = false;
  const viewerTeams: string[] = [];
  const editorTeams: string[] = [];
  const viewerMembers: string[] = [];
  const editorMembers: string[] = [];

  for (const e of entries) {
    if (e.kind === "everyone") {
      if (e.level === "steer") editorEveryone = true;
      else viewerEveryone = true;
    } else if (e.kind === "team") {
      if (e.level === "steer") editorTeams.push(e.value);
      else viewerTeams.push(e.value);
    } else if (e.level === "steer") {
      editorMembers.push(e.value);
    } else {
      viewerMembers.push(e.value);
    }
  }

  return {
    viewers: normalizeCrewAudience(
      {
        memberIds: viewerMembers,
        teams: viewerTeams,
        ...(viewerEveryone ? { everyone: true } : {}),
      },
      ownerId,
    ),
    editors: normalizeCrewAudience(
      {
        memberIds: editorMembers,
        teams: editorTeams,
        ...(editorEveryone ? { everyone: true } : {}),
      },
      ownerId,
    ),
  };
}

export function AccessModeToggle({
  value,
  disabled,
  onChange,
}: {
  readonly value: "private" | "shared";
  readonly disabled?: boolean;
  readonly onChange: (next: "private" | "shared") => void;
}) {
  return (
    <fieldset
      aria-label="Crew visibility"
      className="inline-flex rounded-[8px] border border-[var(--border)] bg-[var(--surface-subtle)] p-0.5"
    >
      {(["private", "shared"] as const).map((mode) => {
        const active = value === mode;
        return (
          <button
            key={mode}
            type="button"
            disabled={disabled}
            aria-pressed={active}
            onClick={() => onChange(mode)}
            className={`h-7 rounded-[6px] px-3 text-[12.5px] font-medium transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50 ${
              active
                ? "bg-[var(--bg)] text-[var(--ink)] shadow-[inset_0_0_0_1px_var(--border)]"
                : "text-[var(--muted)] hover:text-[var(--ink)]"
            }`}
          >
            {mode === "private" ? "Private" : "Shared"}
          </button>
        );
      })}
    </fieldset>
  );
}

export function CrewAccessList({
  viewers,
  editors,
  members,
  teams,
  ownerId,
  disabled = false,
  onChange,
}: {
  readonly viewers: CrewAudience | undefined;
  readonly editors: CrewAudience | undefined;
  readonly members: readonly OrgMember[];
  readonly teams: readonly string[];
  readonly ownerId?: string;
  readonly disabled?: boolean;
  readonly onChange: (next: {
    readonly viewers: CrewAudience | undefined;
    readonly editors: CrewAudience | undefined;
  }) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [activeIdx, setActiveIdx] = useState(0);
  const boxRef = useRef<HTMLDivElement>(null);
  const close = useCallback(() => setOpen(false), []);
  useDismiss(boxRef, open, close);

  const entries = useMemo(
    () => toEntries(viewers, editors, members, ownerId),
    [viewers, editors, members, ownerId],
  );
  const selected = useMemo(() => new Set(entries.map((e) => e.key)), [entries]);

  const candidates = useMemo(() => {
    const out: Candidate[] = [];
    if (!selected.has("everyone")) {
      out.push({
        key: "everyone",
        kind: "everyone",
        value: "everyone",
        label: "Everyone",
        detail: "All workspace members",
      });
    }
    const seenSlugs = new Set<string>();
    for (const raw of teams) {
      const clean = raw.trim();
      const slug = teamSlug(clean);
      const key = `team:${slug}`;
      if (!clean || !slug || seenSlugs.has(slug) || selected.has(key)) continue;
      seenSlugs.add(slug);
      out.push({ key, kind: "team", value: clean, label: clean, detail: "Team" });
    }
    for (const m of members) {
      if (m.id === ownerId) continue;
      const key = `person:${m.id}`;
      if (selected.has(key)) continue;
      out.push({
        key,
        kind: "person",
        value: m.id,
        label: m.name,
        detail: memberTeams(m).join(", ") || m.role,
      });
    }
    return out;
  }, [selected, teams, members, ownerId]);

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return candidates;
    return candidates.filter(
      (c) => c.label.toLowerCase().includes(q) || c.detail.toLowerCase().includes(q),
    );
  }, [candidates, query]);

  const idx = Math.min(activeIdx, Math.max(0, matches.length - 1));

  function add(candidate: Candidate) {
    onChange(fromEntries([...entries, { ...candidate, level: "read" }], ownerId));
    setQuery("");
    setActiveIdx(0);
    setOpen(false);
  }

  return (
    <div className="space-y-2">
      <div ref={boxRef} className="relative">
        <div className="flex h-8 items-center gap-2 rounded-[7px] border border-[var(--border)] bg-[var(--bg)] px-2.5 focus-within:border-[var(--accent)]">
          <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
          <input
            type="text"
            aria-label="Add people or teams"
            disabled={disabled}
            value={query}
            placeholder="Add people or teams…"
            onFocus={() => setOpen(true)}
            onBlur={() => setOpen(false)}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
              setOpen(true);
            }}
            onKeyDown={(e) => {
              if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                setOpen(true);
                return;
              }
              if (e.key === "ArrowDown" && matches.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i + 1) % matches.length);
              } else if (e.key === "ArrowUp" && matches.length > 0) {
                e.preventDefault();
                setActiveIdx((i) => (i - 1 + matches.length) % matches.length);
              } else if (e.key === "Enter" && open && matches[idx]) {
                e.preventDefault();
                add(matches[idx]);
              } else if (e.key === "Escape") {
                setOpen(false);
              }
            }}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-[var(--ink)] outline-none placeholder:text-[var(--muted)] disabled:opacity-50"
          />
        </div>
        {open && !disabled && (
          <ul
            aria-label="Matching people and teams"
            className="fade-in absolute top-full left-0 z-[var(--z-dropdown)] mt-1 max-h-48 w-full overflow-y-auto rounded-[10px] border border-[var(--border)] bg-[var(--bg)] p-1 shadow-[var(--shadow-pop)]"
          >
            {matches.length > 0 ? (
              matches.map((c, i) => (
                <li key={c.key}>
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      add(c);
                    }}
                    className={`flex w-full items-baseline justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-150 ${
                      i === idx
                        ? "bg-[var(--accent-soft)] text-[var(--ink)]"
                        : "text-[var(--ink)] hover:bg-[var(--surface-hover)]"
                    }`}
                  >
                    <span className="min-w-0 truncate font-medium">{c.label}</span>
                    <span className="shrink-0 text-[11.5px] text-[var(--muted)]">{c.detail}</span>
                  </button>
                </li>
              ))
            ) : (
              <li className="px-2.5 py-2 text-[12.5px] text-[var(--muted)]">
                {candidates.length === 0
                  ? "Everyone is already added."
                  : "No matching people or teams."}
              </li>
            )}
          </ul>
        )}
      </div>

      {entries.length > 0 && (
        <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {entries.map((entry) => (
            <li
              key={entry.key}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]"
            >
              <div className="min-w-0 flex-1">
                <span className="font-medium text-[var(--ink)]">{entry.label}</span>
                <span className="ml-1.5 text-[12px] text-[var(--muted)]">{entry.detail}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <select
                  aria-label={`Access level for ${entry.label}`}
                  disabled={disabled}
                  value={entry.level}
                  onChange={(e) =>
                    onChange(
                      fromEntries(
                        entries.map((item) =>
                          item.key === entry.key
                            ? { ...item, level: e.target.value as EntryLevel }
                            : item,
                        ),
                        ownerId,
                      ),
                    )
                  }
                  className={`${INPUT} h-7 py-0 text-[12px]`}
                >
                  <option value="read">Can read</option>
                  <option value="steer">Can steer</option>
                </select>
                <button
                  type="button"
                  disabled={disabled}
                  aria-label={`Remove ${entry.label}`}
                  onClick={() =>
                    onChange(
                      fromEntries(
                        entries.filter((item) => item.key !== entry.key),
                        ownerId,
                      ),
                    )
                  }
                  className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:opacity-40"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function ShareCopyDialog({
  objective,
  ownerId,
  members,
  teams,
  onClose,
  onSubmit,
}: {
  readonly objective: string;
  readonly ownerId?: string;
  readonly members: readonly OrgMember[];
  readonly teams: readonly string[];
  readonly onClose: () => void;
  readonly onSubmit: (access: {
    readonly viewers?: CrewAudience;
    readonly editors?: CrewAudience;
  }) => Promise<{ readonly ok: boolean; readonly message?: string }>;
}) {
  const [viewers, setViewers] = useState<CrewAudience | undefined>(undefined);
  const [editors, setEditors] = useState<CrewAudience | undefined>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, submitting]);

  const shared = hasSharedAudience(viewers, editors, ownerId);

  async function submit() {
    if (!shared || submitting) return;
    setSubmitting(true);
    setError(null);
    const result = await onSubmit({
      ...(viewers ? { viewers } : {}),
      ...(editors ? { editors } : {}),
    });
    setSubmitting(false);
    if (result.ok) onClose();
    else setError(result.message ?? "Could not share a copy.");
  }

  return (
    <div
      className="fade-in fixed inset-0 z-[var(--z-modal)] flex items-center justify-center bg-black/25 p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !submitting) onClose();
      }}
    >
      <dialog
        open
        aria-modal="true"
        aria-labelledby="share-copy-title"
        className="static m-0 flex max-h-[85vh] w-full max-w-[480px] flex-col overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--bg)] p-0 text-[var(--ink)] shadow-[var(--shadow-pop)]"
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3.5">
          <h2 id="share-copy-title" className="text-[15px] font-semibold">
            Share a copy
          </h2>
          <button
            type="button"
            aria-label="Close dialog"
            disabled={submitting}
            onClick={onClose}
            className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form
          className="flex min-h-0 flex-1 flex-col"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-4 text-[13px]">
            <p className="text-[var(--ink-secondary)]">
              Private crews cannot be shared in place. Sharing a copy creates a new shared draft
              with the goal text and nothing else.
            </p>
            <dl className="grid grid-cols-1 gap-x-4 gap-y-1.5 border-y border-[var(--border)] py-3 text-[12.5px] sm:grid-cols-[84px_1fr]">
              <dt className="font-medium text-[var(--ink)]">Copied</dt>
              <dd className="text-[var(--ink-secondary)]">{objective}</dd>
              <dt className="font-medium text-[var(--ink)]">Not copied</dt>
              <dd className="text-[var(--ink-secondary)]">
                Readings, findings, lessons, assignments, approval, and personal connections.
              </dd>
            </dl>
            <div className="space-y-2">
              <p className="text-[12.5px] font-medium text-[var(--ink-secondary)]">
                Who has access
              </p>
              <CrewAccessList
                viewers={viewers}
                editors={editors}
                members={members}
                teams={teams}
                disabled={submitting}
                {...(ownerId ? { ownerId } : {})}
                onChange={(next) => {
                  setViewers(next.viewers);
                  setEditors(next.editors);
                }}
              />
              {!shared && (
                <p className="text-[12px] text-[var(--muted)]">
                  Add at least one person, team, or everyone to share this copy.
                </p>
              )}
            </div>
            {error && (
              <p role="alert" className="text-[12.5px] text-[var(--danger)]">
                {error}
              </p>
            )}
          </div>

          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border)] px-5 py-3">
            <Button variant="ghost" disabled={submitting} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!shared || submitting}>
              {submitting ? "Sharing…" : "Share a copy"}
            </Button>
          </div>
        </form>
      </dialog>
    </div>
  );
}
