import { Sparkles } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type {
  ControlPlane,
  Doctor,
  ModelProvider,
  OrgModelStatus,
  ReasoningEffort,
  SpeedMode,
} from "../../api/controlPlane";
import { ProviderMark } from "../../components/ProviderLogo";
import type { ModelRow } from "../onboarding/setupFlow";
import { ModelsConfigPanel } from "../shared/ModelsConfigPanel";
import { Band, Row, RowButton } from "../shared/Rows";
import {
  ModelPickerPopover,
  type ResolvedProvider,
  findFamilyMatch,
  resolveModelProviders,
} from "./ModelPickerPopover";

interface ModelsPanelProps {
  readonly rows: readonly ModelRow[];
  readonly doctor: Doctor | null;
  readonly modelStatus: OrgModelStatus | null;
  readonly api: ControlPlane;
  readonly offline: boolean;
  readonly onRefresh: () => void;
  readonly onRecheck: () => void;
  readonly onModelSaved: (orgModel: OrgModelStatus["orgModel"]) => void;
  readonly onVerified: (provider: ModelProvider) => void;
}

export function ModelsPanel({ modelStatus, onRefresh, onModelSaved, ...rest }: ModelsPanelProps) {
  const { api, doctor, offline, onVerified } = rest;
  const [openPicker, setOpenPicker] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const orgTriggerRef = useRef<HTMLButtonElement>(null);

  function togglePicker() {
    const opening = !openPicker;
    setOpenPicker(opening);
    if (opening) {
      onRefresh();
    }
  }

  const providers = useMemo(
    () => resolveModelProviders(doctor, modelStatus),
    [doctor, modelStatus],
  );
  const orgMatch = findFamilyMatch(providers, modelStatus?.orgModel ?? null);

  async function handleSelect(
    provider: ResolvedProvider,
    modelId: string,
    reasoningEffort?: ReasoningEffort,
    speedMode?: SpeedMode,
  ) {
    setSaving(true);
    setError(null);
    const selection = {
      provider: provider.id,
      mode: provider.mode,
      model: modelId,
      ...(reasoningEffort ? { reasoningEffort } : {}),
      ...(speedMode ? { speedMode } : {}),
    };
    const res = await api.setModelConfig(selection);
    setSaving(false);
    if (res.ok) {
      onModelSaved(res.data.orgModel);
    } else setError(res.message ?? "Couldn’t save the organization model.");
  }

  return (
    <div className="border-t border-[var(--border)]">
      <Band title="Model routing">
        <div className="relative">
          <Row
            icon={<Sparkles className="h-4 w-4" />}
            name="Organization model"
            detail={
              <span className="inline-flex items-center gap-1.5">
                <ProviderMark id={orgMatch.providerId} size={13} />
                <span>{orgMatch.pillLabel}</span>
              </span>
            }
            trailing={
              <RowButton
                ref={orgTriggerRef}
                disabled={offline}
                aria-expanded={openPicker}
                onClick={togglePicker}
              >
                Choose model
              </RowButton>
            }
          />
          <p className="pb-3 text-[12px] text-[var(--muted)]">
            Measured goals currently require a signed-in Claude CLI on this host.
          </p>
          {error && (
            <p role="alert" className="text-[var(--danger)]">
              {error}
            </p>
          )}
          {openPicker ? (
            <ModelPickerPopover
              providers={providers}
              active={modelStatus?.orgModel ?? null}
              saving={saving}
              placement="down"
              anchorRef={orgTriggerRef}
              onSelect={handleSelect}
              onClose={() => setOpenPicker(false)}
            />
          ) : null}
        </div>
      </Band>
      <ModelsConfigPanel
        {...rest}
        initialMonthlyCapUsd={modelStatus?.orgModel.monthlyCapUsd}
        onModelSaved={onModelSaved}
        onVerified={onVerified}
      />
    </div>
  );
}
