import {
  type CrewAccessLevel,
  type CrewAudience,
  type OrgMember,
  memberTeams,
  normalizeCrewAudience,
  teamSlug,
} from "@horizon/core";
import { ConfirmRemoveButton, SelectField } from "../shared/Rows";

type EntryLevel = Extract<CrewAccessLevel, "read" | "steer">;
const KIND_ORDER = { everyone: 0, team: 1, person: 2 } as const;
interface AccessEntry {
  readonly key: string;
  readonly kind: "everyone" | "team" | "person";
  readonly value: string;
  readonly label: string;
  readonly detail: string;
  readonly level: EntryLevel;
}

const everyoneEntry = (level: EntryLevel): AccessEntry => ({
  key: "everyone",
  kind: "everyone",
  value: "everyone",
  label: "Everyone",
  detail: "All workspace members",
  level,
});

const teamEntry = (name: string, level: EntryLevel): AccessEntry => ({
  key: `team:${teamSlug(name)}`,
  kind: "team",
  value: name,
  label: name,
  detail: "Team",
  level,
});

const personEntry = (id: string, members: readonly OrgMember[], level: EntryLevel): AccessEntry => {
  const member = members.find((m) => m.id === id);
  return {
    key: `person:${id}`,
    kind: "person",
    value: id,
    label: member ? member.name : "Teammate",
    detail: member ? memberTeams(member).join(", ") || member.role : "Person",
    level,
  };
};

function toEntries(
  viewers: CrewAudience | undefined,
  editors: CrewAudience | undefined,
  members: readonly OrgMember[],
  ownerId?: string,
): readonly AccessEntry[] {
  const byKey = new Map<string, AccessEntry>();
  const add = (entry: AccessEntry) => {
    if (!byKey.has(entry.key)) byKey.set(entry.key, entry);
  };
  if (editors?.everyone) add(everyoneEntry("steer"));
  else if (viewers?.everyone) add(everyoneEntry("read"));
  for (const [aud, level] of [
    [editors, "steer"],
    [viewers, "read"],
  ] as const) {
    for (const raw of aud?.teams ?? []) {
      const clean = raw.trim();
      if (clean && teamSlug(clean)) add(teamEntry(clean, level));
    }
    for (const raw of aud?.memberIds ?? []) {
      const clean = raw.trim();
      if (clean && clean !== ownerId) add(personEntry(clean, members, level));
    }
  }
  return [...byKey.values()].sort(
    (a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.label.localeCompare(b.label),
  );
}

function fromEntries(entries: readonly AccessEntry[], ownerId?: string) {
  const build = (level: EntryLevel) => {
    const items = entries.filter((e) => e.level === level);
    return normalizeCrewAudience(
      {
        memberIds: items.filter((e) => e.kind === "person").map((e) => e.value),
        teams: items.filter((e) => e.kind === "team").map((e) => e.value),
        ...(items.some((e) => e.kind === "everyone") ? { everyone: true } : {}),
      },
      ownerId,
    );
  };
  return { viewers: build("read"), editors: build("steer") };
}

export function CrewAccessPicker({
  viewers,
  editors,
  members,
  teams,
  ownerId,
  disabled = false,
  showScope = true,
  onChange,
}: {
  readonly viewers: CrewAudience | undefined;
  readonly editors: CrewAudience | undefined;
  readonly members: readonly OrgMember[];
  readonly teams: readonly string[];
  readonly ownerId?: string;
  readonly disabled?: boolean;
  readonly showScope?: boolean;
  readonly onChange: (next: {
    readonly viewers: CrewAudience | undefined;
    readonly editors: CrewAudience | undefined;
  }) => void;
}) {
  const entries = toEntries(viewers, editors, members, ownerId);
  const selected = new Set(entries.map((e) => e.key));
  const seenTeams = new Set<string>();
  const availableTeams = [...teams, ...members.flatMap((m) => memberTeams(m))]
    .map((t) => t.trim())
    .filter((name) => {
      const slug = teamSlug(name);
      if (!name || !slug || seenTeams.has(slug) || selected.has(`team:${slug}`)) return false;
      seenTeams.add(slug);
      return true;
    });
  const availablePeople = members.filter(
    (m) => m.id !== ownerId && !selected.has(`person:${m.id}`),
  );
  const canAddEveryone = !selected.has("everyone");
  const hasCandidates = canAddEveryone || availableTeams.length > 0 || availablePeople.length > 0;

  function addByKey(key: string) {
    if (key === "everyone") onChange(fromEntries([...entries, everyoneEntry("read")], ownerId));
    else if (key.startsWith("team:")) {
      const team = availableTeams.find((name) => `team:${teamSlug(name)}` === key);
      if (team) onChange(fromEntries([...entries, teamEntry(team, "read")], ownerId));
    } else if (key.startsWith("person:")) {
      const id = key.slice("person:".length);
      if (availablePeople.some((m) => m.id === id))
        onChange(fromEntries([...entries, personEntry(id, members, "read")], ownerId));
    }
  }

  return (
    <div className="space-y-2.5">
      <div className="flex items-center justify-between gap-2 text-[13px]">
        <span className="font-medium text-[var(--ink)]">Access</span>
        {showScope ? (
          <span className="text-[12.5px] text-[var(--muted)]">
            {entries.length === 0 ? "Private" : "Shared"}
          </span>
        ) : null}
      </div>
      <SelectField
        aria-label="Add people or teams"
        wrapperClassName="w-full"
        className="w-full"
        value=""
        disabled={disabled || !hasCandidates}
        onChange={(e) => {
          if (e.target.value) addByKey(e.target.value);
        }}
      >
        <option value="" disabled>
          {hasCandidates ? "Add people or teams…" : "Everyone is already added"}
        </option>
        {canAddEveryone ? <option value="everyone">Everyone</option> : null}
        {availableTeams.length > 0 ? (
          <optgroup label="Teams">
            {availableTeams.map((name) => (
              <option key={name} value={`team:${teamSlug(name)}`}>
                {name}
              </option>
            ))}
          </optgroup>
        ) : null}
        {availablePeople.length > 0 ? (
          <optgroup label="People">
            {availablePeople.map((m) => (
              <option key={m.id} value={`person:${m.id}`}>
                {m.name}
              </option>
            ))}
          </optgroup>
        ) : null}
      </SelectField>
      {entries.length > 0 ? (
        <ul className="divide-y divide-[var(--border)] border-y border-[var(--border)]">
          {entries.map((entry) => (
            <li
              key={entry.key}
              className="flex flex-wrap items-center justify-between gap-2 py-2 text-[13px]"
            >
              <div className="flex min-w-[10rem] flex-1 flex-wrap items-baseline gap-x-1.5">
                <span className="font-medium text-[var(--ink)]">{entry.label}</span>
                <span className="text-[12px] text-[var(--muted)] [overflow-wrap:break-word]">
                  {entry.detail}
                </span>
              </div>
              <div className="flex shrink-0 items-center gap-1.5">
                <SelectField
                  aria-label={`Access level for ${entry.label}`}
                  disabled={disabled}
                  value={entry.level}
                  onChange={(e) => {
                    const level = e.target.value as EntryLevel;
                    onChange(
                      fromEntries(
                        entries.map((item) => (item.key === entry.key ? { ...item, level } : item)),
                        ownerId,
                      ),
                    );
                  }}
                  className="h-7 py-0 text-[12px]"
                >
                  <option value="read">Can read</option>
                  <option value="steer">Can steer</option>
                </SelectField>
                <ConfirmRemoveButton
                  label={`Remove ${entry.label}`}
                  disabled={disabled}
                  onConfirm={() =>
                    onChange(
                      fromEntries(
                        entries.filter((item) => item.key !== entry.key),
                        ownerId,
                      ),
                    )
                  }
                />
              </div>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
