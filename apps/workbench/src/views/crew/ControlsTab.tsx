import type {
  Crew,
  CrewDevEnvironment,
  CrewMode,
  CrewModelTier,
  OrgMember,
  RefiningCorrectionInput,
  RefiningScenario,
  SandboxPool,
} from "@horizon/core";
import { crewMode, memberTeams, normalizeChannelTag } from "@horizon/core";
import { ChevronDown, Hash, Pencil, Plus, X } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import type { ControlPlane, SlackDirectoryChannel } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import { Choice } from "../../components/Choice";
import {
  MentionInput,
  type MentionOption,
  renderWithMentions,
} from "../../components/MentionInput";
import { SettingRow } from "../../components/SettingRow";
import { Switch } from "../../components/Switch";
import { DevEnvironmentEditor } from "./DevEnvironmentEditor";
import { GuardrailTests } from "./GuardrailTests";

const MODES: readonly { readonly id: CrewMode; readonly label: string; readonly hint: string }[] = [
  { id: "dry_run", label: "Dry run", hint: "Drafts only." },
  { id: "guarded", label: "Guarded", hint: "Pauses when a guardrail trips." },
  { id: "full_auto", label: "Full auto", hint: "Runs end to end, daily digest." },
];

export interface ControlsActions {
  readonly onMode: (mode: CrewMode) => void;
  readonly onAddGuardrail: (text: string) => void;
  readonly onEditGuardrail: (oldRule: string, nextText: string) => void;
  readonly onToggleGuardrail: (rule: string) => void;
  readonly onRemoveGuardrail: (rule: string) => void;
  readonly onTestRules: () => void;
  readonly onSaveExample: (input: RefiningCorrectionInput) => void;
  readonly onModelTier: (tier: CrewModelTier) => void;
  readonly onBudget: (usd: number) => void;
  readonly onOwner: (ownerId: string) => void;
  readonly onCollaboratorIds: (collaboratorIds: readonly string[]) => void;
  readonly onChannels: (channels: readonly string[]) => void;
  readonly onTeams: (teams: readonly string[]) => void;
  readonly onPrivacy: (keepPrivate: boolean) => void;
  readonly onToggleCollaborator: (crewId: string) => void;
  readonly onAssignPool: (poolId: string) => void;
  readonly onDevEnvironment: (devEnvironment: CrewDevEnvironment) => void;
  readonly onArchive: () => void;
}

interface ControlsTabProps {
  readonly crew: Crew;
  readonly crews: readonly Crew[];
  readonly members: readonly OrgMember[];
  readonly pools: readonly SandboxPool[];
  readonly defaultPoolId: string;
  readonly scenarios: readonly RefiningScenario[];
  readonly canSteer: boolean;
  readonly canAssignOwner: boolean;
  readonly canArchive: boolean;
  readonly isAdmin: boolean;
  readonly api?: ControlPlane;
  readonly offline?: boolean;
  readonly actions: ControlsActions;
}

export function ControlsTab({
  crew,
  crews,
  members,
  pools,
  defaultPoolId,
  scenarios,
  canSteer,
  canAssignOwner,
  canArchive,
  isAdmin,
  api,
  offline = false,
  actions,
}: ControlsTabProps) {
  const mode = crewMode(crew);
  const [draft, setDraft] = useState("");
  const [editingRule, setEditingRule] = useState<string | null>(null);
  const [editText, setEditText] = useState("");
  const [testing, setTesting] = useState(false);
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [channelDraft, setChannelDraft] = useState("");
  const [slackChannels, setSlackChannels] = useState<readonly SlackDirectoryChannel[]>([]);

  useEffect(() => {
    if (!api || offline) {
      return;
    }
    let cancelled = false;
    void api.getSlackDirectory().then((res) => {
      if (!cancelled && res.ok && res.data.connected) {
        setSlackChannels(res.data.channels);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline]);

  const ownerMember = crew.ownerId ? members.find((m) => m.id === crew.ownerId) : undefined;
  const currentCollaboratorIds = crew.collaboratorIds ?? [];
  const collaboratorMembers = currentCollaboratorIds
    .map((id) => members.find((m) => m.id === id))
    .filter((m): m is OrgMember => Boolean(m));
  const availableCollaborators = members.filter(
    (m) => m.id !== ownerMember?.id && !currentCollaboratorIds.includes(m.id),
  );
  const currentChannels = crew.channels ?? [];
  const suggestedChannels = slackChannels.filter(
    (sc) =>
      !currentChannels.some((c) => c.replace(/^#+/, "").toLowerCase() === sc.name.toLowerCase()),
  );
  const teams = [
    ...new Set([...members.flatMap((m) => memberTeams(m)), ...crew.access.sharedTeams]),
  ];
  const mentions: readonly MentionOption[] = [
    ...members.map((m) => ({
      id: `person-${m.id}`,
      label: m.name,
      detail: m.role,
      kind: "person" as const,
    })),
    ...teams.map((t) => ({
      id: `team-${t}`,
      label: t,
      detail: "Team",
      kind: "team" as const,
    })),
    ...crews
      .filter((c) => c.id !== crew.id)
      .map((c) => ({
        id: `crew-${c.id}`,
        label: c.name,
        detail: "Crew",
        kind: "crew" as const,
      })),
  ];
  const rules = [
    ...(crew.guardrails ?? []).map((rule) => ({ rule, on: true })),
    ...(crew.pausedGuardrails ?? []).map((rule) => ({ rule, on: false })),
  ];

  return (
    <div className="max-w-[760px] divide-y divide-[var(--border)]">
      {!canSteer ? (
        <p className="pb-4 text-[13px] text-[var(--muted)]">
          {ownerMember
            ? `Owned by ${ownerMember.name}. Only the owner can edit settings.${isAdmin ? " As an admin, you can pause or archive this crew." : ""}`
            : isAdmin
              ? "No owner assigned. As an admin, you can assign an owner, pause, or archive this crew."
              : "No owner assigned. Ask an admin to assign an owner."}
        </p>
      ) : null}

      <Section title="Autonomy">
        <fieldset className="divide-y divide-[var(--border)] border-t border-[var(--border)]">
          <legend className="sr-only">Autonomy</legend>
          {MODES.map((m) => (
            <Choice
              key={m.id}
              name="mode"
              checked={mode === m.id}
              disabled={!canSteer}
              onChange={() => actions.onMode(m.id)}
              title={m.label}
              detail={m.hint}
            />
          ))}
        </fieldset>
      </Section>

      <Section title="Guardrails">
        <ul className="divide-y divide-[var(--border)]">
          {rules.map(({ rule, on }) => {
            const editing = canSteer && editingRule === rule;
            return (
              <li key={rule} className="group flex items-center gap-2.5 py-2">
                {editing ? (
                  <form
                    className="flex min-w-0 flex-1 items-center gap-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (editText.trim()) {
                        actions.onEditGuardrail(rule, editText);
                      }
                      setEditingRule(null);
                    }}
                  >
                    <MentionInput
                      autoFocus
                      ariaLabel="Edit guardrail"
                      value={editText}
                      onChange={setEditText}
                      options={mentions}
                      onEscape={() => setEditingRule(null)}
                      className="h-7 w-full rounded-[6px] border border-[var(--accent)] bg-[var(--bg)] px-2 text-[13px] text-[var(--ink)] outline-none"
                    />
                    <Button type="submit" variant="secondary" className="h-7 px-2 text-[12px]">
                      Save
                    </Button>
                    <button
                      type="button"
                      aria-label="Cancel edit"
                      onClick={() => setEditingRule(null)}
                      className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </form>
                ) : (
                  <>
                    {canSteer ? (
                      <button
                        type="button"
                        onClick={() => {
                          setEditingRule(rule);
                          setEditText(rule);
                        }}
                        title="Click to edit guardrail"
                        className={`min-w-0 flex-1 text-left text-[13px] ${on ? "text-[var(--ink)]" : "text-[var(--muted)]"}`}
                      >
                        {renderWithMentions(rule)}
                      </button>
                    ) : (
                      <span
                        className={`min-w-0 flex-1 text-left text-[13px] ${on ? "text-[var(--ink)]" : "text-[var(--muted)]"}`}
                      >
                        {renderWithMentions(rule)}
                      </span>
                    )}
                    {canSteer ? (
                      <button
                        type="button"
                        aria-label={`Edit guardrail: ${rule}`}
                        onClick={() => {
                          setEditingRule(rule);
                          setEditText(rule);
                        }}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-[var(--muted)] opacity-60 transition-opacity duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] group-hover:opacity-100"
                      >
                        <Pencil className="h-3 w-3" />
                      </button>
                    ) : null}
                    <Switch
                      checked={on}
                      label={rule}
                      disabled={!canSteer}
                      onChange={() => actions.onToggleGuardrail(rule)}
                    />
                    {canSteer ? (
                      <button
                        type="button"
                        aria-label={`Remove guardrail: ${rule}`}
                        onClick={() => actions.onRemoveGuardrail(rule)}
                        className="flex h-6 w-6 shrink-0 items-center justify-center rounded-[6px] text-[var(--muted)] opacity-60 transition-opacity duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] group-hover:opacity-100"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    ) : null}
                  </>
                )}
              </li>
            );
          })}
        </ul>
        {canSteer ? (
          <>
            <form
              className="mt-2 flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                if (draft.trim()) {
                  actions.onAddGuardrail(draft);
                  setDraft("");
                }
              }}
            >
              <Plus aria-hidden="true" className="h-3.5 w-3.5 text-[var(--muted)]" />
              <MentionInput
                value={draft}
                onChange={setDraft}
                options={mentions}
                ariaLabel="Add guardrail"
                placeholder="Add guardrail, e.g. Ask @name before merging or sending"
                className="h-8 w-full border-b border-[var(--border)] bg-transparent text-[13px] outline-none transition-[border-color] duration-150 placeholder:text-[var(--faint)] focus:border-[var(--accent)]"
              />
              <Button type="submit" disabled={!draft.trim()} className="h-7 px-2.5 text-[12.5px]">
                Add
              </Button>
            </form>
            <button
              type="button"
              aria-expanded={testing}
              onClick={() => {
                if (!testing && scenarios.length === 0) {
                  actions.onTestRules();
                }
                setTesting((v) => !v);
              }}
              className="mt-4 inline-flex items-center gap-1.5 text-[13px] font-medium text-[var(--ink)]"
            >
              Test rules on 3 examples
              <ChevronDown
                aria-hidden="true"
                className={`h-3.5 w-3.5 transition-transform duration-150 ${testing ? "rotate-180" : ""}`}
              />
            </button>
            {testing ? (
              <GuardrailTests scenarios={scenarios} onSave={actions.onSaveExample} />
            ) : null}
          </>
        ) : null}
      </Section>

      <Section title="Budget & access">
        <SettingRow
          title="Fleet model mix"
          detail="Sets which models lead planning, parallel specialists, and fast checks run on."
        >
          <select
            aria-label="Fleet model mix"
            value={crew.modelTier ?? "balanced"}
            disabled={!canSteer}
            onChange={(e) => actions.onModelTier(e.target.value as CrewModelTier)}
            className="h-8 rounded-[8px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-60"
          >
            <option value="economy">Low cost (Sonnet + Haiku)</option>
            <option value="balanced">Balanced (Sonnet + Haiku)</option>
            <option value="frontier">Max capability (Opus + Sonnet)</option>
          </select>
        </SettingRow>
        <SettingRow title="Daily spend cap" detail="Proactive work pauses when it's hit.">
          <BudgetField
            value={crew.dailyBudgetUsd ?? 0}
            spent={crew.spentTodayUsd ?? 0}
            readOnly={!canSteer}
            onSave={actions.onBudget}
          />
        </SettingRow>
        <SettingRow
          title="Crew owner"
          detail="This crew runs through its owner's connected accounts and routes approvals to them."
        >
          {members.length > 0 && canAssignOwner ? (
            <select
              aria-label="Crew owner"
              value={ownerMember?.id ?? ""}
              onChange={(e) => {
                if (e.target.value) {
                  actions.onOwner(e.target.value);
                }
              }}
              className="h-8 rounded-[8px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
            >
              {!ownerMember ? <option value="">Select owner…</option> : null}
              {members.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name} · {memberTeams(m).join(", ") || m.role}
                </option>
              ))}
            </select>
          ) : (
            <span className="text-[13px] text-[var(--ink-secondary)]">
              {ownerMember ? ownerMember.name : "Unowned"}
            </span>
          )}
        </SettingRow>
        <SettingRow
          title="Collaborators"
          detail="Teammates mentioned on updates. Crews run only through the owner's connectors."
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {collaboratorMembers.map((m) => (
              <span
                key={m.id}
                className="inline-flex items-center gap-1.5 rounded-[7px] border border-[var(--border)] bg-[var(--bg)] py-1 pr-2 pl-2.5 text-[12.5px]"
              >
                <span className="font-medium text-[var(--ink)]">{m.name}</span>
                <span className="text-[var(--muted)]">{m.team}</span>
                {canSteer ? (
                  <button
                    type="button"
                    aria-label={`Remove collaborator ${m.name}`}
                    onClick={() =>
                      actions.onCollaboratorIds(currentCollaboratorIds.filter((id) => id !== m.id))
                    }
                    className="flex h-4 w-4 items-center justify-center rounded-[4px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                ) : null}
              </span>
            ))}
            {canSteer && availableCollaborators.length > 0 ? (
              <select
                aria-label="Add collaborator"
                value=""
                onChange={(e) => {
                  const id = e.target.value;
                  if (id) {
                    actions.onCollaboratorIds([...currentCollaboratorIds, id]);
                  }
                }}
                className="h-7 rounded-[7px] border border-dashed border-[var(--border-strong)] bg-[var(--bg)] px-2.5 text-[12px] text-[var(--muted)] outline-none hover:border-[var(--ink-secondary)] hover:text-[var(--ink)] focus:border-[var(--accent)]"
              >
                <option value="">+ Add teammate</option>
                {availableCollaborators.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {m.team}
                  </option>
                ))}
              </select>
            ) : collaboratorMembers.length === 0 ? (
              <span className="text-[12.5px] text-[var(--muted)]">Only the crew owner</span>
            ) : null}
          </div>
        </SettingRow>
        <SettingRow
          title="Channels"
          detail="Slack channels where this crew posts updates and routes approvals."
        >
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {currentChannels.map((ch) => (
                <span
                  key={ch}
                  className="inline-flex items-center gap-1.5 rounded-[7px] border border-[var(--border)] bg-[var(--bg)] py-1 pr-2 pl-2.5 text-[12.5px]"
                >
                  <span className="font-mono-code text-[12px] text-[var(--ink)]">{ch}</span>
                  {canSteer ? (
                    <button
                      type="button"
                      aria-label={`Remove channel ${ch}`}
                      onClick={() => actions.onChannels(currentChannels.filter((c) => c !== ch))}
                      className="flex h-4 w-4 items-center justify-center rounded-[4px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  ) : null}
                </span>
              ))}
              {!canSteer && currentChannels.length === 0 ? (
                <span className="text-[12.5px] text-[var(--muted)]">None</span>
              ) : null}
              {canSteer ? (
                <form
                  className="inline-flex items-center gap-1"
                  onSubmit={(e) => {
                    e.preventDefault();
                    const tag = normalizeChannelTag(channelDraft);
                    if (
                      tag &&
                      !currentChannels.some((c) => c.toLowerCase() === tag.toLowerCase())
                    ) {
                      actions.onChannels([...currentChannels, tag]);
                    }
                    setChannelDraft("");
                  }}
                >
                  <div className="flex h-7 items-center gap-1 rounded-[7px] border border-[var(--border)] bg-[var(--bg)] px-2.5 focus-within:border-[var(--accent)]">
                    <Hash aria-hidden="true" className="h-3 w-3 text-[var(--muted)]" />
                    <input
                      aria-label="Add Slack channel"
                      value={channelDraft}
                      onChange={(e) => setChannelDraft(e.target.value)}
                      placeholder="channel"
                      className="font-mono-code w-24 bg-transparent text-[12px] text-[var(--ink)] outline-none placeholder:font-sans placeholder:text-[var(--faint)]"
                    />
                  </div>
                  {channelDraft.trim() ? (
                    <Button type="submit" variant="secondary" className="h-7 px-2 text-[12px]">
                      Add
                    </Button>
                  ) : null}
                </form>
              ) : null}
            </div>
            {canSteer && suggestedChannels.length > 0 ? (
              <div className="flex flex-wrap gap-1">
                {suggestedChannels.slice(0, 6).map((sc) => (
                  <button
                    key={sc.id}
                    type="button"
                    onClick={() => actions.onChannels([...currentChannels, `#${sc.name}`])}
                    className="font-mono-code rounded-[6px] border border-[var(--border)] px-2 py-0.5 text-[11.5px] text-[var(--muted)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                  >
                    + #{sc.name}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
        </SettingRow>
        <SettingRow
          title="Shared team visibility"
          detail="Teams that share visibility and org wiki context with this crew."
        >
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {teams.map((team) => (
              <Check
                key={team}
                label={team}
                checked={crew.access.sharedTeams.includes(team)}
                disabled={!canSteer}
                onChange={() =>
                  actions.onTeams(
                    crew.access.sharedTeams.includes(team)
                      ? crew.access.sharedTeams.filter((t) => t !== team)
                      : [...crew.access.sharedTeams, team],
                  )
                }
              />
            ))}
          </div>
        </SettingRow>
        <SettingRow title="Keep personal Gmail & Calendar private">
          <Switch
            checked={crew.access.personalToSharedPolicy === "deny"}
            label="Keep personal Gmail & Calendar private"
            disabled={!canSteer}
            onChange={() => actions.onPrivacy(crew.access.personalToSharedPolicy !== "deny")}
          />
        </SettingRow>
        <SettingRow title="Can collaborate with">
          <div className="flex flex-wrap gap-x-4 gap-y-1.5">
            {crews.some((c) => c.id !== crew.id) ? (
              crews
                .filter((c) => c.id !== crew.id)
                .map((peer) => (
                  <Check
                    key={peer.id}
                    label={peer.name}
                    checked={crew.collaborations.some((c) => c.peerCrewId === peer.id)}
                    disabled={!canSteer}
                    onChange={() => actions.onToggleCollaborator(peer.id)}
                  />
                ))
            ) : (
              <span className="text-[12.5px] text-[var(--muted)]">No other crews yet</span>
            )}
          </div>
        </SettingRow>
      </Section>

      {!canSteer && canArchive ? (
        <div className="py-6">
          {confirmArchive ? (
            <div className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--ink)]">
              Archive {crew.name}? All of its work stops.
              <Button
                className="h-7 px-2.5 text-[12.5px] text-[var(--danger)]"
                onClick={actions.onArchive}
              >
                Archive crew
              </Button>
              <Button
                variant="ghost"
                className="h-7 px-2.5 text-[12.5px]"
                onClick={() => setConfirmArchive(false)}
              >
                Cancel
              </Button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setConfirmArchive(true)}
              className="text-[13px] text-[var(--danger)]"
            >
              Archive crew…
            </button>
          )}
        </div>
      ) : null}

      <div className="py-6">
        <details>
          <summary className="cursor-pointer text-[13px] font-medium text-[var(--ink-secondary)]">
            Advanced
          </summary>
          <div className="mt-4 space-y-5">
            <label className="block">
              <span className="text-[12.5px] text-[var(--muted)]">
                Sandbox (inherits the org default unless it needs a VPC or GPU)
              </span>
              <select
                value={crew.sandboxPoolId}
                disabled={!canSteer}
                onChange={(e) => actions.onAssignPool(e.target.value)}
                className="mt-1.5 h-8 w-full rounded-[8px] border border-[var(--border)] bg-[var(--bg)] px-2.5 text-[13px] outline-none focus:border-[var(--accent)] disabled:cursor-not-allowed disabled:opacity-60"
              >
                {pools.map((p) => (
                  <option
                    key={p.id}
                    value={p.id}
                    disabled={p.id !== crew.sandboxPoolId && p.capacityUsed >= p.capacityMax}
                  >
                    {p.name}
                    {p.id === defaultPoolId ? " (org default)" : ""}
                  </option>
                ))}
              </select>
            </label>
            {canSteer ? (
              <DevEnvironmentEditor
                key={crew.id}
                {...(crew.devEnvironment ? { value: crew.devEnvironment } : {})}
                onSave={actions.onDevEnvironment}
              />
            ) : null}
            <div>
              <div className="text-[12.5px] text-[var(--muted)]">Peer contracts</div>
              <ul className="font-mono-code mt-1 space-y-0.5 text-[12px] text-[var(--ink-secondary)]">
                {crew.collaborations.map((c) => (
                  <li key={c.contractSchema + c.peerCrewId}>
                    {c.contractSchema} · {c.allowedTopics.join(", ")}
                  </li>
                ))}
                {crew.collaborations.length === 0 ? (
                  <li className="font-sans text-[var(--muted)]">None</li>
                ) : null}
              </ul>
            </div>
            {canSteer && canArchive ? (
              <div>
                {confirmArchive ? (
                  <div className="flex flex-wrap items-center gap-2 text-[13px] text-[var(--ink)]">
                    Archive {crew.name}? All of its work stops.
                    <Button
                      className="h-7 px-2.5 text-[12.5px] text-[var(--danger)]"
                      onClick={actions.onArchive}
                    >
                      Archive crew
                    </Button>
                    <Button
                      variant="ghost"
                      className="h-7 px-2.5 text-[12.5px]"
                      onClick={() => setConfirmArchive(false)}
                    >
                      Cancel
                    </Button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmArchive(true)}
                    className="text-[13px] text-[var(--danger)]"
                  >
                    Archive crew…
                  </button>
                )}
              </div>
            ) : null}
          </div>
        </details>
      </div>
    </div>
  );
}

function Section({ title, children }: { readonly title: string; readonly children: ReactNode }) {
  return (
    <section className="py-6 first:pt-0">
      <h2 className="mb-3 text-[14px] font-semibold">{title}</h2>
      {children}
    </section>
  );
}

function Check({
  label,
  checked,
  disabled = false,
  onChange,
}: {
  readonly label: string;
  readonly checked: boolean;
  readonly disabled?: boolean;
  readonly onChange: () => void;
}) {
  return (
    <label
      className={`inline-flex items-center gap-2 text-[13px] text-[var(--ink-secondary)] ${
        disabled ? "cursor-default opacity-60" : "cursor-pointer"
      }`}
    >
      <input
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={onChange}
        className="h-3.5 w-3.5 accent-[var(--accent)]"
      />
      {label}
    </label>
  );
}

function BudgetField({
  value,
  spent,
  readOnly = false,
  onSave,
}: {
  readonly value: number;
  readonly spent: number;
  readonly readOnly?: boolean;
  readonly onSave: (usd: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));

  useEffect(() => {
    setDraft(String(value));
  }, [value]);

  const parsed = Number(draft);
  const valid = draft.trim() !== "" && Number.isFinite(parsed) && parsed >= 0;
  const dirty = valid && parsed !== value;
  const atCap = value > 0 && spent >= value;
  const remaining = value > 0 ? Math.max(0, value - spent) : null;

  if (readOnly) {
    return (
      <div className="tabular-nums text-[13px] text-[var(--ink-secondary)]">
        {value > 0 ? `$${value}/day` : "Unlimited"} · ${spent.toFixed(2)} spent today
        {remaining !== null ? ` · $${remaining.toFixed(2)} left` : ""}
      </div>
    );
  }

  function commit() {
    if (dirty) {
      onSave(parsed);
    } else if (!valid) {
      setDraft(String(value));
    }
  }

  function addHeadroom(delta: number) {
    const nextCap = Math.ceil(Math.max(value, spent)) + delta;
    setDraft(String(nextCap));
    onSave(nextCap);
  }

  return (
    <div className="tabular-nums space-y-1.5 text-[13px]">
      <div className="flex flex-wrap items-center gap-2.5">
        <label className="flex items-center gap-1 text-[var(--ink)]">
          $
          <input
            aria-label="Daily spend cap in dollars"
            inputMode="decimal"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={commit}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                commit();
              }
            }}
            className="h-8 w-20 rounded-[6px] border border-[var(--border)] px-2 text-right outline-none focus:border-[var(--accent)]"
          />
          <span className="text-[var(--muted)]">/ day</span>
        </label>
        {dirty ? (
          <Button variant="primary" onClick={commit} className="h-7 px-2.5 text-[12px]">
            Save
          </Button>
        ) : null}
        <span className="text-[12px] text-[var(--muted)]">
          ${spent.toFixed(2)} spent today
          {remaining !== null ? ` · $${remaining.toFixed(2)} left` : " · unlimited"}
        </span>
        {atCap ? (
          <div className="flex items-center gap-1.5">
            <Button
              variant="secondary"
              onClick={() => addHeadroom(25)}
              className="h-7 px-2 text-[12px]"
            >
              +$25
            </Button>
            <Button
              variant="secondary"
              onClick={() => addHeadroom(50)}
              className="h-7 px-2 text-[12px]"
            >
              +$50
            </Button>
          </div>
        ) : null}
      </div>
      {atCap ? (
        <p className="text-[12px] text-[var(--danger)]" role="alert">
          Daily cap reached (${spent.toFixed(2)} spent of ${value.toFixed(2)}/day). Raise total cap
          above ${spent.toFixed(2)} or click +$25 / +$50 to resume immediately.
        </p>
      ) : null}
    </div>
  );
}
