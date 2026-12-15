import type { ModelRoute } from "@horizon/core";
import { BookOpen, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ControlPlane,
  Doctor,
  ModelProvider,
  OrgModelStatus,
  ReasoningEffort,
  SpeedMode,
} from "../../api/controlPlane";
import { ProviderMark } from "../../components/ProviderLogo";
import {
  ModelPickerPopover,
  type ResolvedProvider,
  findFamilyMatch,
  resolveModelProviders,
} from "../new-crew/ModelPickerPopover";
import type { ModelRow } from "../onboarding/setupFlow";
import { ModelsConfigPanel } from "../shared/ModelsConfigPanel";
import { Band, Row, RowButton } from "../shared/Rows";

interface ModelsPanelProps {
  readonly routes: readonly ModelRoute[];
  readonly rows: readonly ModelRow[];
  readonly doctor: Doctor | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onRecheck: () => void;
  readonly onVerified: (provider: ModelProvider) => void;
}

type PickerTarget = "org" | "wiki" | null;

export function ModelsPanel({ routes, ...rest }: ModelsPanelProps) {
  const { api, doctor, offline, onVerified } = rest;
  const [modelStatus, setModelStatus] = useState<OrgModelStatus | null>(null);
  const [openPicker, setOpenPicker] = useState<PickerTarget>(null);
  const [saving, setSaving] = useState(false);
  const pickerAreaRef = useRef<HTMLDivElement>(null);

  const loadStatus = useCallback(async () => {
    if (offline) {
      return;
    }
    const res = await api.getModelStatus();
    if (res.ok) {
      setModelStatus(res.data);
    }
  }, [api, offline]);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!openPicker) {
      return;
    }
    function onDocClick(e: MouseEvent) {
      if (pickerAreaRef.current && !pickerAreaRef.current.contains(e.target as Node)) {
        setOpenPicker(null);
      }
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpenPicker(null);
      }
    }
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onKey);
    };
  }, [openPicker]);

  const providers = useMemo(
    () => resolveModelProviders(doctor, modelStatus),
    [doctor, modelStatus],
  );
  const orgMatch = findFamilyMatch(providers, modelStatus?.orgModel ?? null);
  const wikiSelection = modelStatus?.orgModel.wikiModel ?? null;
  const wikiMatch = findFamilyMatch(providers, wikiSelection ?? modelStatus?.orgModel ?? null);

  async function handleSelect(
    target: Exclude<PickerTarget, null>,
    provider: ResolvedProvider,
    modelId: string,
    reasoningEffort?: ReasoningEffort,
    speedMode?: SpeedMode,
  ) {
    setSaving(true);
    const selection = {
      provider: provider.id,
      mode: provider.mode,
      model: modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(speedMode ? { speedMode } : {}),
    };
    const res = await api.setModelConfig(target === "wiki" ? { wikiModel: selection } : selection);
    setSaving(false);
    if (res.ok) {
      setModelStatus((prev) =>
        prev
          ? { ...prev, orgModel: res.data.orgModel }
          : {
              orgModel: res.data.orgModel,
              savedApiKeys: { anthropic: false, openai: false, gemini: false, openrouter: false },
            },
      );
      setOpenPicker(null);
    }
  }

  async function handleResetWikiModel() {
    setSaving(true);
    const res = await api.setModelConfig({ wikiModel: null });
    setSaving(false);
    if (res.ok) {
      setModelStatus((prev) => (prev ? { ...prev, orgModel: res.data.orgModel } : prev));
    }
  }

  const total = routes.reduce((sum, r) => sum + r.monthlySpendUsd, 0);

  return (
    <div className="border-t border-[var(--border)]">
      <div ref={pickerAreaRef}>
        <Band title="Model routing">
          <div className="relative">
            <Row
              icon={<Sparkles className="h-4 w-4" />}
              name="Default crew model"
              detail={
                <span className="inline-flex items-center gap-1.5">
                  <ProviderMark id={orgMatch.providerId} size={13} />
                  <span>{orgMatch.pillLabel}</span>
                </span>
              }
              trailing={
                <RowButton
                  disabled={offline}
                  aria-expanded={openPicker === "org"}
                  onClick={() => setOpenPicker((v) => (v === "org" ? null : "org"))}
                >
                  Choose model
                </RowButton>
              }
            />
            {openPicker === "org" ? (
              <ModelPickerPopover
                providers={providers}
                active={modelStatus?.orgModel ?? null}
                saving={saving}
                placement="down"
                onSelect={(prov, modelId, effort, speed) =>
                  handleSelect("org", prov, modelId, effort, speed)
                }
                onClose={() => setOpenPicker(null)}
              />
            ) : null}
          </div>
          <div className="relative">
            <Row
              icon={<BookOpen className="h-4 w-4" />}
              name="Company Knowledge wiki"
              detail={
                wikiSelection ? (
                  <span className="inline-flex items-center gap-1.5">
                    <ProviderMark id={wikiMatch.providerId} size={13} />
                    <span>{wikiMatch.pillLabel}</span>
                  </span>
                ) : (
                  `Follows default crew model · ${orgMatch.pillLabel}`
                )
              }
              trailing={
                <div className="flex items-center gap-2">
                  {wikiSelection ? (
                    <button
                      type="button"
                      disabled={offline || saving}
                      onClick={() => void handleResetWikiModel()}
                      className="text-[12.5px] text-[var(--muted)] hover:text-[var(--ink)] hover:underline disabled:opacity-50"
                    >
                      Use default
                    </button>
                  ) : null}
                  <RowButton
                    disabled={offline}
                    aria-expanded={openPicker === "wiki"}
                    onClick={() => setOpenPicker((v) => (v === "wiki" ? null : "wiki"))}
                  >
                    Choose model
                  </RowButton>
                </div>
              }
            />
            {openPicker === "wiki" ? (
              <ModelPickerPopover
                providers={providers}
                active={wikiSelection ?? modelStatus?.orgModel ?? null}
                saving={saving}
                placement="down"
                onSelect={(prov, modelId, effort, speed) =>
                  handleSelect("wiki", prov, modelId, effort, speed)
                }
                onClose={() => setOpenPicker(null)}
              />
            ) : null}
          </div>
        </Band>
      </div>
      <ModelsConfigPanel
        {...rest}
        initialMonthlyCapUsd={modelStatus?.orgModel.monthlyCapUsd}
        onVerified={(provider) => {
          onVerified(provider);
          void loadStatus();
        }}
      />
      {routes.length > 0 ? (
        <Band title="This month">
          {routes.map((route) => (
            <Row
              key={route.id}
              icon={null}
              name={<span className="font-mono-code text-[12.5px]">{route.model}</span>}
              detail={route.status === "fallback" ? `Fallback · ${route.usage}` : route.usage}
              trailing={
                <span className="tabular-nums text-[13px] text-[var(--ink)]">
                  ${route.monthlySpendUsd.toLocaleString()}
                </span>
              }
            />
          ))}
          <Row
            icon={null}
            name={<span className="text-[var(--muted)]">Total</span>}
            trailing={
              <span className="tabular-nums text-[13px] font-medium text-[var(--ink)]">
                ${total.toLocaleString()}
              </span>
            }
          />
        </Band>
      ) : null}
    </div>
  );
}
