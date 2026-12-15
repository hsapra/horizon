import { ArrowUp, ChevronDown, Plug } from "lucide-react";
import { type RefObject, useEffect, useMemo, useRef, useState } from "react";
import type {
  ControlPlane,
  Doctor,
  OrgModelStatus,
  ReasoningEffort,
  SpeedMode,
} from "../../api/controlPlane";
import { type ProviderLogoId, ProviderMark } from "../../components/ProviderLogo";
import {
  ModelPickerPopover,
  type ResolvedProvider,
  findFamilyMatch,
  resolveModelProviders,
} from "./ModelPickerPopover";
import type { ConnectedIntegration } from "./StarterRecipes";

const ALL_SURFACES: readonly { readonly id: ProviderLogoId; readonly name: string }[] = [
  { id: "github", name: "GitHub" },
  { id: "slack", name: "Slack" },
  { id: "teams", name: "Microsoft Teams" },
  { id: "linear", name: "Linear" },
  { id: "notion", name: "Notion" },
  { id: "airtable", name: "Airtable" },
  { id: "stripe", name: "Stripe" },
  { id: "sentry", name: "Sentry" },
  { id: "datadog", name: "Datadog" },
  { id: "posthog", name: "PostHog" },
  { id: "hubspot", name: "HubSpot" },
  { id: "resend", name: "Resend" },
];

interface ComposerBarProps {
  readonly draft: string;
  readonly placeholder: string;
  readonly busy: boolean;
  readonly composerRef: RefObject<HTMLTextAreaElement | null>;
  readonly api?: ControlPlane | undefined;
  readonly offline: boolean;
  readonly connectedTools: readonly ConnectedIntegration[];
  readonly onDraftChange: (value: string) => void;
  readonly onSubmit: () => void;
  readonly onOpenSettings?: (() => void) | undefined;
}

export function ComposerBar({
  draft,
  placeholder,
  busy,
  composerRef,
  api,
  offline,
  connectedTools,
  onDraftChange,
  onSubmit,
  onOpenSettings,
}: ComposerBarProps) {
  const [doctor, setDoctor] = useState<Doctor | null>(null);
  const [modelStatus, setModelStatus] = useState<OrgModelStatus | null>(null);
  const [popover, setPopover] = useState<"models" | "tools" | null>(null);
  const [savingModel, setSavingModel] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!api || offline) {
      return;
    }
    let cancelled = false;
    void Promise.all([api.getDoctor(), api.getModelStatus()]).then(([docRes, modRes]) => {
      if (cancelled) {
        return;
      }
      if (docRes.ok) {
        setDoctor(docRes.data);
      }
      if (modRes.ok) {
        setModelStatus(modRes.data);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [api, offline]);

  useEffect(() => {
    if (!popover) {
      return;
    }
    function onDocClick(event: MouseEvent) {
      if (wrapRef.current && !wrapRef.current.contains(event.target as Node)) {
        setPopover(null);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        setPopover(null);
      }
    }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [popover]);

  const providers = useMemo(
    () => resolveModelProviders(doctor, modelStatus),
    [doctor, modelStatus],
  );
  const active = findFamilyMatch(providers, modelStatus?.orgModel ?? null);

  async function pickModel(
    prov: ResolvedProvider,
    modelId: string,
    reasoningEffort?: ReasoningEffort,
    speedMode?: SpeedMode,
  ) {
    if (!prov.connected || !api || offline) {
      return;
    }
    setSavingModel(true);
    const res = await api.setModelConfig({
      provider: prov.id,
      mode: prov.mode,
      model: modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(speedMode ? { speedMode } : {}),
    });
    setSavingModel(false);
    if (res.ok) {
      setModelStatus((prev) =>
        prev
          ? { ...prev, orgModel: res.data.orgModel }
          : {
              orgModel: res.data.orgModel,
              savedApiKeys: { anthropic: false, openai: false, gemini: false, openrouter: false },
            },
      );
    }
  }

  const connectedIds = new Set(connectedTools.map((c) => c.id));
  const unconnectedSurfaces = ALL_SURFACES.filter((s) => !connectedIds.has(s.id));

  return (
    <div ref={wrapRef} className="relative sticky bottom-0 bg-[var(--bg)] pt-2 pb-6">
      {popover === "models" ? (
        <ModelPickerPopover
          providers={providers}
          active={modelStatus?.orgModel ?? null}
          saving={savingModel}
          onSelect={pickModel}
          onClose={() => setPopover(null)}
          onOpenSettings={onOpenSettings}
        />
      ) : null}

      {popover === "tools" ? (
        <section
          aria-label="Connected tools"
          className="fade-in absolute bottom-full left-0 z-[var(--z-dropdown)] mb-2 w-[min(360px,100%)] overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--bg)] shadow-[var(--shadow-pop)]"
        >
          <div className="divide-y divide-[var(--border)]">
            <div className="p-3">
              <div className="text-[11.5px] font-medium text-[var(--muted)]">Connected</div>
              {connectedTools.length > 0 ? (
                <ul className="mt-2 space-y-1.5">
                  {connectedTools.map((tool) => (
                    <li
                      key={`${tool.id}-${tool.name}`}
                      className="flex items-center gap-2 text-[12.5px] text-[var(--ink)]"
                    >
                      <ProviderMark id={tool.id} size={15} />
                      <span className="font-medium">{tool.name}</span>
                      {tool.account ? (
                        <span className="truncate text-[var(--muted)]">{tool.account}</span>
                      ) : null}
                      <span
                        aria-hidden="true"
                        className="ml-auto h-1.5 w-1.5 shrink-0 rounded-full bg-[var(--live)]"
                      />
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="mt-1.5 text-[12px] text-[var(--muted)]">
                  No external connectors connected yet.
                </p>
              )}
            </div>
            {unconnectedSurfaces.length > 0 ? (
              <div className="p-3">
                <div className="text-[11.5px] font-medium text-[var(--muted)]">Not connected</div>
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {unconnectedSurfaces.map((s) => (
                    <span
                      key={s.id}
                      className="inline-flex items-center gap-1.5 rounded-[6px] border border-[var(--border)] px-2 py-0.5 text-[11.5px] text-[var(--muted)] opacity-75"
                    >
                      <ProviderMark id={s.id} size={12} />
                      {s.name}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}
            {onOpenSettings ? (
              <div className="bg-[var(--sidebar)] px-3 py-2 text-[12px]">
                <button
                  type="button"
                  onClick={() => {
                    setPopover(null);
                    onOpenSettings();
                  }}
                  className="font-medium text-[var(--ink)] hover:underline"
                >
                  Connect or manage tools in Workspace settings →
                </button>
              </div>
            ) : null}
          </div>
        </section>
      ) : null}

      <form
        className="rounded-[12px] border border-[var(--border-strong)] bg-[var(--bg)] shadow-[var(--shadow-pop)] transition-[border-color] duration-150 focus-within:border-[var(--accent)]"
        onSubmit={(e) => {
          e.preventDefault();
          onSubmit();
        }}
      >
        <label className="block px-3.5 pt-2.5 pb-1">
          <span className="sr-only">Message</span>
          <textarea
            ref={composerRef}
            value={draft}
            onChange={(e) => onDraftChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                onSubmit();
              }
            }}
            rows={2}
            placeholder={placeholder}
            className="max-h-40 w-full resize-none bg-transparent text-[14px] leading-[1.45] outline-none placeholder:text-[var(--faint)]"
          />
        </label>

        <div className="flex items-center justify-between gap-2 px-2.5 pt-1 pb-2">
          <button
            type="button"
            aria-expanded={popover === "tools"}
            onClick={() => setPopover(popover === "tools" ? null : "tools")}
            className={`inline-flex h-7 items-center gap-1.5 rounded-[8px] px-2 text-[12px] transition-colors duration-150 ${
              popover === "tools"
                ? "bg-[var(--accent-soft)] text-[var(--ink)]"
                : "text-[var(--ink-secondary)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            }`}
          >
            {connectedTools.length > 0 ? (
              <>
                <span className="flex items-center gap-1">
                  {connectedTools.slice(0, 3).map((t) => (
                    <ProviderMark key={`${t.id}-${t.name}`} id={t.id} size={14} />
                  ))}
                </span>
                <span className="tabular-nums">
                  {connectedTools.length === 1
                    ? connectedTools[0]?.account
                      ? `${connectedTools[0].name} (${connectedTools[0].account})`
                      : connectedTools[0]?.name
                    : `${connectedTools.length} tools`}
                </span>
              </>
            ) : (
              <>
                <Plug aria-hidden="true" className="h-3.5 w-3.5 text-[var(--muted)]" />
                <span>No tools connected</span>
              </>
            )}
            <ChevronDown aria-hidden="true" className="h-3 w-3 text-[var(--muted)]" />
          </button>

          <div className="flex items-center gap-1.5">
            <button
              type="button"
              aria-expanded={popover === "models"}
              onClick={() => setPopover(popover === "models" ? null : "models")}
              className={`inline-flex h-7 items-center gap-1.5 rounded-[8px] border px-2 text-[12px] font-medium transition-colors duration-150 ${
                popover === "models"
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--ink)]"
                  : "border-[var(--border)] bg-[var(--surface-subtle)] text-[var(--ink)] hover:bg-[var(--surface-hover)]"
              }`}
            >
              <ProviderMark id={active.providerId} size={14} />
              <span className="max-w-[180px] truncate">{active.pillLabel}</span>
              <ChevronDown aria-hidden="true" className="h-3 w-3 text-[var(--muted)]" />
            </button>
            <button
              type="submit"
              aria-label="Send"
              disabled={!draft.trim() || busy}
              className="pressable flex h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-[var(--primary)] text-[var(--on-primary)] disabled:opacity-25"
            >
              <ArrowUp aria-hidden="true" className="h-3.5 w-3.5" strokeWidth={2.2} />
            </button>
          </div>
        </div>
      </form>
    </div>
  );
}
