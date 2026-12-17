import { type CrewPlan, type OrgMember, deriveCrewSharedTeams, memberTeams } from "@horizon/core";
import { Check, ChevronDown, FileCode2, Hash, Pencil, Plus, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { SlackDirectoryChannel } from "../../api/controlPlane";
import { Button } from "../../components/Button";
import {
  MentionInput,
  type MentionOption,
  renderWithMentions,
} from "../../components/MentionInput";
import { SimulationCard } from "./ChatCards";

export interface CrewCharterCardProps {
  readonly plan: CrewPlan;
  readonly name: string;
  readonly nameTaken: boolean;
  readonly statusLabel?: "Drafting" | "Dry run" | "Active";
  readonly members: readonly OrgMember[];
  readonly activeUserId?: string;
  readonly mentions?: readonly MentionOption[];
  readonly slackChannels?: readonly SlackDirectoryChannel[];
  readonly onNameChange: (name: string) => void;
  readonly onOwnerChange: (memberId: string) => void;
  readonly onAddKpi: (label: string, target: string) => void;
  readonly onUpdateKpi: (
    index: number,
    patch: { readonly label?: string; readonly target?: string },
  ) => void;
  readonly onRemoveKpi: (index: number) => void;
  readonly onToggleGuardrail: (guardrailId: string) => void;
  readonly onEditGuardrail: (guardrailId: string, text: string) => void;
  readonly onRemoveGuardrail: (guardrailId: string) => void;
  readonly onAddGuardrail: (text: string) => void;
  readonly onToggleCollaborator: (memberId: string) => void;
  readonly onAddChannel: (channel: string) => void;
  readonly onRemoveChannel: (channel: string) => void;
  readonly onApproveScenario: (scenarioId: string) => void;
  readonly onCorrectScenario: (scenarioId: string, note: string) => void;
}

export function CrewCharterCard(props: CrewCharterCardProps) {
  const { plan, members, activeUserId, mentions = [], slackChannels = [] } = props;
  const effectiveOwnerId = plan.ownerId ?? activeUserId ?? members[0]?.id;
  const owner = members.find((m) => m.id === effectiveOwnerId) ?? members[0];
  const collaboratorMembers = (plan.collaboratorIds ?? [])
    .map((id) => members.find((m) => m.id === id))
    .filter((m): m is OrgMember => Boolean(m));
  const channels = plan.channels ?? [];
  const derivedTeams = deriveCrewSharedTeams(members, owner?.id, plan.collaboratorIds);

  const [ownerMenuOpen, setOwnerMenuOpen] = useState(false);
  const [collabMenuOpen, setCollabMenuOpen] = useState(false);
  const [editingRole, setEditingRole] = useState(false);
  const [roleDraft, setRoleDraft] = useState(props.name);

  const [editingKpiIdx, setEditingKpiIdx] = useState<number | null>(null);
  const [kpiLabelDraft, setKpiLabelDraft] = useState("");
  const [kpiTargetDraft, setKpiTargetDraft] = useState("");
  const [addingKpi, setAddingKpi] = useState(false);
  const [newKpiLabel, setNewKpiLabel] = useState("");
  const [newKpiTarget, setNewKpiTarget] = useState("");

  const [editingGuardrailId, setEditingGuardrailId] = useState<string | null>(null);
  const [guardrailEditText, setGuardrailEditText] = useState("");
  const [guardrailDraft, setGuardrailDraft] = useState("");
  const [channelDraft, setChannelDraft] = useState("");

  const ownerRef = useRef<HTMLDivElement>(null);
  const collabRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setRoleDraft(props.name);
  }, [props.name]);

  useEffect(() => {
    if (!ownerMenuOpen && !collabMenuOpen) {
      return;
    }
    function onPointerDown(event: MouseEvent) {
      const target = event.target as Node;
      if (ownerMenuOpen && ownerRef.current && !ownerRef.current.contains(target)) {
        setOwnerMenuOpen(false);
      }
      if (collabMenuOpen && collabRef.current && !collabRef.current.contains(target)) {
        setCollabMenuOpen(false);
      }
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setOwnerMenuOpen(false);
        setCollabMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [ownerMenuOpen, collabMenuOpen]);

  function commitRole() {
    const clean = roleDraft.trim();
    if (clean) {
      props.onNameChange(clean);
    } else {
      setRoleDraft(props.name);
    }
    setEditingRole(false);
  }

  function startKpiEdit(index: number) {
    const kpi = plan.kpis[index];
    if (!kpi) {
      return;
    }
    setEditingKpiIdx(index);
    setKpiLabelDraft(kpi.label);
    setKpiTargetDraft(kpi.target);
  }

  function saveKpiEdit(index: number) {
    if (kpiLabelDraft.trim()) {
      props.onUpdateKpi(index, { label: kpiLabelDraft, target: kpiTargetDraft });
    }
    setEditingKpiIdx(null);
  }

  function submitNewKpi() {
    if (!newKpiLabel.trim()) {
      return;
    }
    props.onAddKpi(newKpiLabel, newKpiTarget);
    setNewKpiLabel("");
    setNewKpiTarget("");
    setAddingKpi(false);
  }

  function submitChannel() {
    if (!channelDraft.trim()) {
      return;
    }
    props.onAddChannel(channelDraft);
    setChannelDraft("");
  }

  const suggestedChannels = slackChannels.filter(
    (sc) => !channels.some((c) => c.replace(/^#+/, "").toLowerCase() === sc.name.toLowerCase()),
  );

  return (
    <section
      aria-label="Crew charter"
      className="rounded-[12px] border border-[var(--border)] bg-[var(--bg)]"
    >
      {/* Header Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--border)] px-5 py-3.5">
        <span className="inline-flex items-center gap-1.5 rounded-full bg-[var(--surface-subtle)] px-2.5 py-1 text-[12px] font-medium text-[var(--ink-secondary)]">
          <span aria-hidden="true" className="h-1.5 w-1.5 rounded-full bg-[var(--live)]" />
          {props.statusLabel ?? "Drafting"}
        </span>

        <div ref={ownerRef} className="relative">
          {members.length > 0 && owner ? (
            <>
              <button
                type="button"
                aria-label="Crew owner"
                aria-expanded={ownerMenuOpen}
                onClick={() => setOwnerMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1.5 rounded-[8px] px-2 py-1 text-[12.5px] transition-colors duration-150 hover:bg-[var(--surface-hover)]"
              >
                <span className="text-[var(--muted)]">Owner</span>
                <span className="font-medium text-[var(--ink)]">{owner.name}</span>
                <span className="text-[var(--muted)]">· {owner.team || owner.role}</span>
                <ChevronDown aria-hidden="true" className="h-3.5 w-3.5 text-[var(--muted)]" />
              </button>
              {ownerMenuOpen ? (
                <div
                  role="menu"
                  aria-label="Select crew owner"
                  className="fade-in absolute top-full right-0 z-[var(--z-dropdown)] mt-1.5 w-64 overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg)] py-1 shadow-[var(--shadow-pop)]"
                >
                  {members.map((m) => {
                    const selected = m.id === owner.id;
                    return (
                      <button
                        key={m.id}
                        type="button"
                        role="menuitemradio"
                        aria-checked={selected}
                        onClick={() => {
                          props.onOwnerChange(m.id);
                          setOwnerMenuOpen(false);
                        }}
                        className={`flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[12.5px] transition-colors duration-150 ${
                          selected
                            ? "bg-[var(--accent-soft)] text-[var(--ink)]"
                            : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                        }`}
                      >
                        <span className="min-w-0 truncate">
                          <span className="font-medium text-[var(--ink)]">{m.name}</span>
                          <span className="text-[var(--muted)]">
                            {" "}
                            · {memberTeams(m).join(", ") || m.role}
                          </span>
                        </span>
                        {selected ? (
                          <Check
                            aria-hidden="true"
                            className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]"
                          />
                        ) : null}
                      </button>
                    );
                  })}
                </div>
              ) : null}
            </>
          ) : (
            <span className="text-[12.5px] text-[var(--muted)]">Owner · You</span>
          )}
        </div>
      </div>

      {/* Body: 4 aligned 2-column rows */}
      <div className="space-y-5 px-5 py-5">
        {/* Row 1: Role */}
        <div className="grid grid-cols-1 items-start gap-y-1.5 sm:grid-cols-[120px_1fr] sm:gap-x-5">
          <div className="pt-0.5 text-[13px] font-medium text-[var(--muted)]">Role</div>
          <div className="min-w-0">
            {editingRole ? (
              <form
                className="flex items-center gap-1.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  commitRole();
                }}
              >
                <input
                  aria-label="Crew name"
                  value={roleDraft}
                  onChange={(e) => setRoleDraft(e.target.value)}
                  onBlur={commitRole}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setRoleDraft(props.name);
                      setEditingRole(false);
                    }
                  }}
                  className="h-7 min-w-0 flex-1 rounded-[6px] border border-[var(--accent)] bg-[var(--bg)] px-2 text-[14px] font-semibold text-[var(--ink)] outline-none"
                />
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setEditingRole(true)}
                title="Click to rename crew"
                className="group inline-flex max-w-full items-center gap-1.5 text-left"
              >
                <span className="truncate text-[14.5px] font-semibold tracking-[-0.01em] text-[var(--ink)]">
                  {props.name || "Untitled crew"}
                </span>
                <Pencil
                  aria-hidden="true"
                  className="h-3 w-3 shrink-0 text-[var(--muted)] opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                />
              </button>
            )}
            <p className="mt-0.5 text-[13px] leading-[1.45] text-[var(--muted)]">{plan.goal}</p>
            {props.nameTaken ? (
              <p role="alert" className="mt-1 text-[12px] text-[var(--danger)]">
                A crew with this name already exists — click the role above to rename it.
              </p>
            ) : null}
          </div>
        </div>

        {/* Row 2: Key Results */}
        <div className="grid grid-cols-1 items-start gap-y-1.5 sm:grid-cols-[120px_1fr] sm:gap-x-5">
          <div className="pt-0.5 text-[13px] font-medium text-[var(--muted)]">Key Results</div>
          <div className="min-w-0 space-y-2">
            <ul className="space-y-1.5">
              {plan.kpis.map((kpi, idx) => {
                const editing = editingKpiIdx === idx;
                return (
                  <li key={`${kpi.label}-${idx}`} className="group flex items-start gap-2.5">
                    <span
                      aria-hidden="true"
                      className="mt-[6px] h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--live)]"
                    />
                    {editing ? (
                      <form
                        className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          saveKpiEdit(idx);
                        }}
                      >
                        <input
                          aria-label="Key result label"
                          value={kpiLabelDraft}
                          onChange={(e) => setKpiLabelDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") {
                              setEditingKpiIdx(null);
                            }
                          }}
                          className="h-7 min-w-[140px] flex-1 rounded-[6px] border border-[var(--accent)] bg-[var(--bg)] px-2 text-[13px] text-[var(--ink)] outline-none"
                        />
                        <input
                          aria-label="Key result target"
                          value={kpiTargetDraft}
                          onChange={(e) => setKpiTargetDraft(e.target.value)}
                          placeholder="Target (e.g. ≥ 95%)"
                          className="tabular-nums h-7 w-28 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 text-[13px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                        />
                        <Button type="submit" variant="secondary" className="h-7 px-2 text-[12px]">
                          Save
                        </Button>
                        <button
                          type="button"
                          aria-label="Cancel key result edit"
                          onClick={() => setEditingKpiIdx(null)}
                          className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => startKpiEdit(idx)}
                          title="Click to edit key result"
                          className="tabular-nums min-w-0 flex-1 text-left text-[13px] leading-[1.45] text-[var(--ink)] hover:text-[var(--ink-secondary)]"
                        >
                          <span>{kpi.label}</span>
                          {kpi.target ? (
                            <span className="ml-1.5 font-medium text-[var(--ink-secondary)]">
                              {kpi.target}
                            </span>
                          ) : null}
                        </button>
                        {plan.kpis.length > 1 ? (
                          <button
                            type="button"
                            aria-label={`Remove key result: ${kpi.label}`}
                            onClick={() => props.onRemoveKpi(idx)}
                            className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-[var(--muted)] opacity-0 transition-opacity duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] group-hover:opacity-100 focus-visible:opacity-100"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        ) : null}
                      </>
                    )}
                  </li>
                );
              })}
            </ul>

            {addingKpi ? (
              <form
                className="flex flex-wrap items-center gap-1.5 pt-0.5"
                onSubmit={(e) => {
                  e.preventDefault();
                  submitNewKpi();
                }}
              >
                <input
                  aria-label="New key result"
                  value={newKpiLabel}
                  onChange={(e) => setNewKpiLabel(e.target.value)}
                  placeholder="Metric or outcome"
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      setAddingKpi(false);
                    }
                  }}
                  className="h-7 min-w-[140px] flex-1 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 text-[12.5px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
                <input
                  aria-label="New key result target"
                  value={newKpiTarget}
                  onChange={(e) => setNewKpiTarget(e.target.value)}
                  placeholder="Target (e.g. < 15m)"
                  className="tabular-nums h-7 w-28 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 text-[12.5px] text-[var(--ink)] outline-none focus:border-[var(--accent)]"
                />
                <Button
                  type="submit"
                  variant="secondary"
                  disabled={!newKpiLabel.trim()}
                  className="h-7 px-2 text-[12px]"
                >
                  Add
                </Button>
                <button
                  type="button"
                  aria-label="Cancel adding key result"
                  onClick={() => setAddingKpi(false)}
                  className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              </form>
            ) : (
              <button
                type="button"
                onClick={() => setAddingKpi(true)}
                className="inline-flex items-center gap-1 text-[12px] text-[var(--muted)] transition-colors duration-150 hover:text-[var(--ink)]"
              >
                <Plus aria-hidden="true" className="h-3 w-3" />
                Add key result
              </button>
            )}
          </div>
        </div>

        {/* Row 3: Guardrails */}
        <div className="grid grid-cols-1 items-start gap-y-1.5 sm:grid-cols-[120px_1fr] sm:gap-x-5">
          <div className="pt-0.5 text-[13px] font-medium text-[var(--muted)]">Guardrails</div>
          <div className="min-w-0 space-y-2">
            <ul className="space-y-1.5">
              {plan.guardrails.map((g) => {
                const editing = editingGuardrailId === g.id;
                return (
                  <li key={g.id} className="group flex items-start gap-2.5">
                    <input
                      type="checkbox"
                      aria-label={g.text}
                      checked={g.enabled}
                      onChange={() => props.onToggleGuardrail(g.id)}
                      className="mt-[3px] h-3.5 w-3.5 shrink-0 cursor-pointer accent-[var(--accent)]"
                    />
                    {editing ? (
                      <form
                        className="flex min-w-0 flex-1 items-center gap-1.5"
                        onSubmit={(e) => {
                          e.preventDefault();
                          if (guardrailEditText.trim()) {
                            props.onEditGuardrail(g.id, guardrailEditText);
                          }
                          setEditingGuardrailId(null);
                        }}
                      >
                        <MentionInput
                          autoFocus
                          ariaLabel="Edit guardrail"
                          value={guardrailEditText}
                          onChange={setGuardrailEditText}
                          options={mentions}
                          onEscape={() => setEditingGuardrailId(null)}
                          className="h-7 w-full rounded-[6px] border border-[var(--accent)] bg-[var(--bg)] px-2 text-[13px] text-[var(--ink)] outline-none"
                        />
                        <Button type="submit" variant="secondary" className="h-7 px-2 text-[12px]">
                          Save
                        </Button>
                        <button
                          type="button"
                          aria-label="Cancel guardrail edit"
                          onClick={() => setEditingGuardrailId(null)}
                          className="flex h-7 w-7 items-center justify-center rounded-[6px] text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </form>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setEditingGuardrailId(g.id);
                            setGuardrailEditText(g.text);
                          }}
                          title="Click to edit guardrail"
                          className={`min-w-0 flex-1 text-left text-[13px] leading-[1.45] ${
                            g.enabled ? "text-[var(--ink)]" : "text-[var(--muted)] line-through"
                          }`}
                        >
                          {renderWithMentions(g.text)}
                        </button>
                        <button
                          type="button"
                          aria-label={`Remove guardrail: ${g.text}`}
                          onClick={() => props.onRemoveGuardrail(g.id)}
                          className="flex h-5 w-5 shrink-0 items-center justify-center rounded-[5px] text-[var(--muted)] opacity-0 transition-opacity duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)] group-hover:opacity-100 focus-visible:opacity-100"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </>
                    )}
                  </li>
                );
              })}
            </ul>

            <form
              className="flex items-center gap-1.5 pt-0.5"
              onSubmit={(e) => {
                e.preventDefault();
                if (guardrailDraft.trim()) {
                  props.onAddGuardrail(guardrailDraft);
                  setGuardrailDraft("");
                }
              }}
            >
              <Plus aria-hidden="true" className="h-3 w-3 shrink-0 text-[var(--muted)]" />
              <MentionInput
                value={guardrailDraft}
                onChange={setGuardrailDraft}
                options={mentions}
                ariaLabel="Add guardrail"
                placeholder="Add guardrail, e.g. Ask @name before sending"
                className="h-7 w-full bg-transparent text-[12.5px] text-[var(--ink)] outline-none placeholder:text-[var(--faint)]"
              />
              {guardrailDraft.trim() ? (
                <Button type="submit" variant="secondary" className="h-6 px-2 text-[11.5px]">
                  Add
                </Button>
              ) : null}
            </form>
          </div>
        </div>

        {/* Row 4: Collaborators */}
        <div className="grid grid-cols-1 items-start gap-y-1.5 sm:grid-cols-[120px_1fr] sm:gap-x-5">
          <div className="pt-1 text-[13px] font-medium text-[var(--muted)]">Collaborators</div>
          <div ref={collabRef} className="relative min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              {collaboratorMembers.map((m) => (
                <span
                  key={m.id}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] py-1 pr-2 pl-3 text-[12.5px]"
                >
                  <span className="font-medium text-[var(--ink)]">{m.name}</span>
                  <span className="text-[var(--muted)]">{m.team}</span>
                  <button
                    type="button"
                    aria-label={`Remove collaborator ${m.name}`}
                    onClick={() => props.onToggleCollaborator(m.id)}
                    className="flex h-4 w-4 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}

              {channels.map((ch) => (
                <span
                  key={ch}
                  className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border)] bg-[var(--bg)] py-1 pr-2 pl-3 text-[12.5px]"
                >
                  <span className="font-mono-code text-[12px] text-[var(--ink)]">{ch}</span>
                  <button
                    type="button"
                    aria-label={`Remove channel ${ch}`}
                    onClick={() => props.onRemoveChannel(ch)}
                    className="flex h-4 w-4 items-center justify-center rounded-full text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}

              <button
                type="button"
                aria-expanded={collabMenuOpen}
                onClick={() => setCollabMenuOpen((v) => !v)}
                className="inline-flex items-center gap-1 rounded-full border border-dashed border-[var(--border-strong)] px-2.5 py-1 text-[12px] text-[var(--muted)] transition-colors duration-150 hover:border-[var(--ink-secondary)] hover:text-[var(--ink)]"
              >
                <Plus aria-hidden="true" className="h-3 w-3" />
                Add
              </button>
            </div>

            {derivedTeams.length > 0 ? (
              <p className="mt-2 text-[12px] text-[var(--muted)]">
                Shared team access:{" "}
                <span className="text-[var(--ink-secondary)]">{derivedTeams.join(", ")}</span>
              </p>
            ) : null}

            {collabMenuOpen ? (
              <div
                aria-label="Add collaborators and channels"
                className="fade-in absolute top-full left-0 z-[var(--z-dropdown)] mt-2 w-[min(340px,100%)] overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--bg)] shadow-[var(--shadow-pop)]"
              >
                <div className="divide-y divide-[var(--border)]">
                  {members.length > 0 ? (
                    <div className="p-3">
                      <div className="text-[12px] font-medium text-[var(--muted)]">Teammates</div>
                      <ul className="mt-2 max-h-40 space-y-1 overflow-y-auto">
                        {members.map((m) => {
                          const isOwner = m.id === owner?.id;
                          const selected = (plan.collaboratorIds ?? []).includes(m.id);
                          return (
                            <li key={m.id}>
                              <button
                                type="button"
                                disabled={isOwner}
                                onClick={() => props.onToggleCollaborator(m.id)}
                                className={`flex w-full items-center justify-between gap-2 rounded-[6px] px-2 py-1 text-left text-[12.5px] transition-colors duration-150 ${
                                  selected
                                    ? "bg-[var(--accent-soft)] text-[var(--ink)]"
                                    : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                                } disabled:cursor-default disabled:opacity-60`}
                              >
                                <span className="min-w-0 truncate">
                                  <span className="font-medium text-[var(--ink)]">{m.name}</span>
                                  <span className="text-[var(--muted)]"> · {m.team}</span>
                                </span>
                                {isOwner ? (
                                  <span className="shrink-0 text-[11.5px] text-[var(--muted)]">
                                    Owner
                                  </span>
                                ) : selected ? (
                                  <Check
                                    aria-hidden="true"
                                    className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]"
                                  />
                                ) : null}
                              </button>
                            </li>
                          );
                        })}
                      </ul>
                    </div>
                  ) : null}

                  <div className="p-3">
                    <div className="text-[12px] font-medium text-[var(--muted)]">Channels</div>
                    <form
                      className="mt-2 flex items-center gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        submitChannel();
                      }}
                    >
                      <div className="flex h-7 min-w-0 flex-1 items-center gap-1 rounded-[6px] border border-[var(--border)] bg-[var(--bg)] px-2 focus-within:border-[var(--accent)]">
                        <Hash aria-hidden="true" className="h-3 w-3 shrink-0 text-[var(--muted)]" />
                        <input
                          aria-label="Add Slack channel"
                          value={channelDraft}
                          onChange={(e) => setChannelDraft(e.target.value)}
                          placeholder="leads, eng-alerts…"
                          className="font-mono-code min-w-0 flex-1 bg-transparent text-[12px] text-[var(--ink)] outline-none placeholder:font-sans placeholder:text-[var(--faint)]"
                        />
                      </div>
                      <Button
                        type="submit"
                        variant="secondary"
                        disabled={!channelDraft.trim()}
                        className="h-7 px-2 text-[12px]"
                      >
                        Add
                      </Button>
                    </form>
                    {suggestedChannels.length > 0 ? (
                      <div className="mt-2 flex flex-wrap gap-1">
                        {suggestedChannels.slice(0, 8).map((sc) => (
                          <button
                            key={sc.id}
                            type="button"
                            onClick={() => props.onAddChannel(`#${sc.name}`)}
                            className="font-mono-code rounded-full border border-[var(--border)] px-2 py-0.5 text-[11.5px] text-[var(--ink-secondary)] transition-colors duration-150 hover:border-[var(--border-strong)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
                          >
                            #{sc.name}
                          </button>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              </div>
            ) : null}
          </div>
        </div>
      </div>

      {/* Collapsible Footer Disclosure — open by default while launch checks are pending */}
      <div className="border-t border-[var(--border)] px-5 py-3">
        <details
          open={plan.scenarios.some((s) => s.status === "pending")}
          className="text-[12.5px]"
        >
          <summary className="tabular-nums cursor-pointer text-[12px] text-[var(--muted)] hover:text-[var(--ink)]">
            Initial architecture ({plan.scripts.length}{" "}
            {plan.scripts.length === 1 ? "script" : "scripts"} · {plan.agents.length}{" "}
            {plan.agents.length === 1 ? "agent" : "agents"}) & {plan.scenarios.length} sample{" "}
            {plan.scenarios.length === 1 ? "check" : "checks"}
          </summary>

          <div className="mt-3 space-y-4 border-t border-[var(--border)] pt-3">
            <div className="grid grid-cols-1 gap-x-6 gap-y-4 sm:grid-cols-2">
              <div>
                <div className="text-[12px] font-semibold text-[var(--ink-secondary)]">
                  Deterministic code · $0
                </div>
                <ul className="mt-2 space-y-2">
                  {plan.scripts.map((s) => (
                    <li key={s.path} className="flex items-start gap-2">
                      <FileCode2
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--ink-secondary)]"
                      />
                      <span className="min-w-0">
                        <span className="font-mono-code block truncate text-[12px] text-[var(--ink)]">
                          {s.path}
                        </span>
                        <span className="line-clamp-2 block text-[12px] text-[var(--muted)]">
                          {s.does}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <div className="text-[12px] font-semibold text-[var(--ink-secondary)]">
                  Autonomous judgment
                </div>
                <ul className="mt-2 space-y-2">
                  {plan.agents.map((a) => (
                    <li key={a.name} className="flex items-start gap-2">
                      <Sparkles
                        aria-hidden="true"
                        className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--muted)]"
                      />
                      <span className="min-w-0">
                        <span className="block text-[12.5px] font-medium text-[var(--ink)]">
                          {a.name}
                        </span>
                        <span className="line-clamp-2 block text-[12px] text-[var(--muted)]">
                          {a.role}
                        </span>
                      </span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {plan.scenarios.length > 0 ? (
              <div className="border-t border-[var(--border)] pt-3">
                <SimulationCard
                  scenarios={plan.scenarios}
                  mentions={mentions}
                  onApprove={props.onApproveScenario}
                  onCorrect={props.onCorrectScenario}
                />
              </div>
            ) : null}
          </div>
        </details>
      </div>
    </section>
  );
}
