import { Check, Plus, Search, Star, Zap } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type {
  Doctor,
  ModelMode,
  ModelProvider,
  ModelSelection,
  OrgModelStatus,
  ReasoningEffort,
  SpeedMode,
} from "../../api/controlPlane";
import { ProviderMark } from "../../components/ProviderLogo";

export interface ModelFamily {
  readonly key: string;
  readonly providerId: ModelProvider;
  readonly label: string;
  readonly shortLabel: string;
  readonly defaultModelId: string;
  readonly efforts: readonly {
    readonly effort: ReasoningEffort;
    readonly label: string;
    readonly modelId: string;
  }[];
}

export interface ResolvedProvider {
  readonly id: ModelProvider;
  readonly name: string;
  readonly connected: boolean;
  readonly mode: ModelMode;
  readonly statusLabel: string;
  readonly families: readonly ModelFamily[];
}

const EFFORT_LABELS: Record<ReasoningEffort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const EFFORT_ORDER: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const FULL_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high", "xhigh", "max"];
const STANDARD_EFFORTS: readonly ReasoningEffort[] = ["low", "medium", "high"];

function makeUniformFamily(
  providerId: ModelProvider,
  id: string,
  label: string,
  efforts: readonly ReasoningEffort[],
): ModelFamily {
  const shortLabel = label.replace(/^(Claude|Gemini|OpenAI)\s+/i, "");
  return {
    key: `${providerId}:${id}`,
    providerId,
    label,
    shortLabel,
    defaultModelId: id,
    efforts: efforts.map((effort) => ({ effort, label: EFFORT_LABELS[effort], modelId: id })),
  };
}

function parseEffortSuffix(
  id: string,
  label: string,
): {
  readonly baseId: string;
  readonly baseLabel: string;
  readonly effort: ReasoningEffort;
} | null {
  const idMatch = id.match(/^(.*)-(low|medium|high|xhigh|max)$/i);
  if (!idMatch?.[1] || !idMatch[2]) {
    return null;
  }
  const effort = idMatch[2].toLowerCase() as ReasoningEffort;
  const baseLabel = label.replace(/\s*\((Low|Medium|High|XHigh|Extra High|Max)\)\s*$/i, "").trim();
  return { baseId: idMatch[1], baseLabel: baseLabel || idMatch[1], effort };
}

function groupCliModels(
  providerId: ModelProvider,
  rawModels: readonly { readonly id: string; readonly label: string }[],
): readonly ModelFamily[] {
  const map = new Map<
    string,
    {
      label: string;
      variants: Map<ReasoningEffort, string>;
      standaloneId?: string;
    }
  >();

  for (const m of rawModels) {
    const parsed = parseEffortSuffix(m.id, m.label);
    if (parsed) {
      const existing = map.get(parsed.baseId) ?? {
        label: parsed.baseLabel,
        variants: new Map<ReasoningEffort, string>(),
      };
      existing.variants.set(parsed.effort, m.id);
      map.set(parsed.baseId, existing);
    } else {
      map.set(m.id, {
        label: m.label,
        variants: new Map(),
        standaloneId: m.id,
      });
    }
  }

  const out: ModelFamily[] = [];
  for (const [baseId, entry] of map.entries()) {
    const shortLabel = entry.label.replace(/^(Claude|Gemini)\s+/i, "");
    if (entry.variants.size > 0) {
      const efforts = EFFORT_ORDER.filter((e) => entry.variants.has(e)).map((effort) => ({
        effort,
        label: EFFORT_LABELS[effort],
        modelId: entry.variants.get(effort) ?? baseId,
      }));
      const defaultModelId =
        entry.variants.get("medium") ?? entry.variants.get("high") ?? efforts[0]?.modelId ?? baseId;
      out.push({
        key: `${providerId}:${baseId}`,
        providerId,
        label: entry.label,
        shortLabel,
        defaultModelId,
        efforts,
      });
    } else {
      const id = entry.standaloneId ?? baseId;
      out.push({
        key: `${providerId}:${id}`,
        providerId,
        label: entry.label,
        shortLabel,
        defaultModelId: id,
        efforts: STANDARD_EFFORTS.map((effort) => ({
          effort,
          label: EFFORT_LABELS[effort],
          modelId: id,
        })),
      });
    }
  }
  return out;
}

const STATIC_CATALOG: readonly {
  readonly id: ModelProvider;
  readonly name: string;
  readonly defaultMode: ModelMode;
  readonly cliFamilies?: readonly ModelFamily[];
  readonly families: readonly ModelFamily[];
}[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    defaultMode: "cli",
    cliFamilies: [
      makeUniformFamily("anthropic", "opus", "Claude Opus", FULL_EFFORTS),
      makeUniformFamily("anthropic", "sonnet", "Claude Sonnet", FULL_EFFORTS),
      makeUniformFamily("anthropic", "haiku", "Claude Haiku", STANDARD_EFFORTS),
    ],
    families: [
      makeUniformFamily("anthropic", "claude-opus-4-6", "Claude Opus 4.6", FULL_EFFORTS),
      makeUniformFamily("anthropic", "claude-sonnet-4-6", "Claude Sonnet 4.6", FULL_EFFORTS),
      makeUniformFamily("anthropic", "claude-haiku-4-5", "Claude Haiku 4.5", STANDARD_EFFORTS),
    ],
  },
  {
    id: "gemini",
    name: "Google Gemini",
    defaultMode: "cli",
    families: [
      makeUniformFamily("gemini", "gemini-2.5-pro", "Gemini 2.5 Pro", STANDARD_EFFORTS),
      makeUniformFamily("gemini", "gemini-2.5-flash", "Gemini 2.5 Flash", STANDARD_EFFORTS),
    ],
  },
  {
    id: "openai",
    name: "OpenAI",
    defaultMode: "api_key",
    families: [
      makeUniformFamily("openai", "gpt-4.1", "GPT-4.1", STANDARD_EFFORTS),
      makeUniformFamily("openai", "gpt-4o", "GPT-4o", STANDARD_EFFORTS),
      makeUniformFamily("openai", "gpt-4o-mini", "GPT-4o mini", []),
    ],
  },
  {
    id: "ollama",
    name: "Ollama",
    defaultMode: "local",
    families: [makeUniformFamily("ollama", "qwen2.5-coder:14b", "Qwen 2.5 Coder 14B", [])],
  },
  {
    id: "openrouter",
    name: "OpenRouter",
    defaultMode: "api_key",
    families: [
      makeUniformFamily("openrouter", "anthropic/claude-opus-4-6", "Claude Opus 4.6", FULL_EFFORTS),
      makeUniformFamily(
        "openrouter",
        "anthropic/claude-sonnet-4-6",
        "Claude Sonnet 4.6",
        FULL_EFFORTS,
      ),
      makeUniformFamily(
        "openrouter",
        "anthropic/claude-haiku-4-5",
        "Claude Haiku 4.5",
        STANDARD_EFFORTS,
      ),
    ],
  },
];

export function resolveModelProviders(
  doctor: Doctor | null,
  modelStatus: OrgModelStatus | null,
): readonly ResolvedProvider[] {
  return STATIC_CATALOG.map((entry) => {
    if (entry.id === "ollama") {
      const connected = Boolean(doctor?.ollamaReachable);
      const localFamilies =
        doctor && doctor.ollamaModels.length > 0
          ? doctor.ollamaModels.map((m) => makeUniformFamily("ollama", m, m, []))
          : entry.families;
      return {
        id: entry.id,
        name: entry.name,
        connected,
        mode: "local",
        statusLabel: connected
          ? `${localFamilies.length} local ${localFamilies.length === 1 ? "model" : "models"}`
          : "Ollama not running",
        families: localFamilies,
      };
    }

    const cli = doctor?.clis.find((c) => c.id === entry.id);
    const hasKey = Boolean(modelStatus?.savedApiKeys[entry.id]);
    const cliReady = Boolean(cli?.installed && cli.authenticated);
    const connected = cliReady || hasKey;
    const mode: ModelMode = hasKey ? "api_key" : cliReady ? "cli" : entry.defaultMode;
    const statusLabel = hasKey
      ? "API key connected"
      : cliReady
        ? `${cli?.binary === "agy" ? "Antigravity (agy)" : (cli?.binary ?? entry.id)} CLI signed in`
        : cli?.installed
          ? `Run ${cli.loginCommand} to sign in`
          : "Not connected";
    const dynamicCliFamilies =
      mode === "cli" && cli?.models && cli.models.length > 0
        ? groupCliModels(entry.id, cli.models)
        : null;
    const families =
      dynamicCliFamilies ??
      (mode === "cli" && entry.cliFamilies ? entry.cliFamilies : entry.families);
    return { id: entry.id, name: entry.name, connected, mode, statusLabel, families };
  });
}

export function findFamilyMatch(
  providers: readonly ResolvedProvider[],
  active: ModelSelection | null,
): {
  readonly providerId: ModelProvider;
  readonly family: ModelFamily | null;
  readonly effort: ReasoningEffort;
  readonly pillLabel: string;
} {
  if (!active) {
    const first = providers.find((p) => p.connected) ?? providers[0];
    const fam = first?.families[0] ?? null;
    return {
      providerId: first?.id ?? "anthropic",
      family: fam,
      effort: "medium",
      pillLabel: fam ? fam.label : "Choose model",
    };
  }
  const prov = providers.find((p) => p.id === active.provider);
  const fam =
    prov?.families.find(
      (f) => f.defaultModelId === active.model || f.efforts.some((e) => e.modelId === active.model),
    ) ?? null;
  const matchedVariant = fam?.efforts.find((e) => e.modelId === active.model);
  const effort =
    active.reasoningEffort ??
    matchedVariant?.effort ??
    (fam?.efforts.some((e) => e.effort === "medium") ? "medium" : fam?.efforts[0]?.effort) ??
    "medium";
  const baseLabel = fam?.label ?? active.model ?? prov?.name ?? "Model";
  const effortTag = fam && fam.efforts.length > 0 ? ` ${EFFORT_LABELS[effort]}` : "";
  return {
    providerId: active.provider,
    family: fam,
    effort,
    pillLabel: `${baseLabel}${effortTag}`,
  };
}

const FAV_STORAGE_KEY = "horizon.favoriteModels";

function loadFavorites(): readonly string[] {
  try {
    const raw = window.localStorage.getItem(FAV_STORAGE_KEY);
    if (!raw) {
      return [];
    }
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
  } catch {
    return [];
  }
}

interface ModelPickerPopoverProps {
  readonly providers: readonly ResolvedProvider[];
  readonly active: ModelSelection | null;
  readonly saving: boolean;
  readonly placement?: "up" | "down";
  readonly onSelect: (
    provider: ResolvedProvider,
    modelId: string,
    reasoningEffort?: ReasoningEffort,
    speedMode?: SpeedMode,
  ) => void | Promise<void>;
  readonly onClose: () => void;
  readonly onOpenSettings?: (() => void) | undefined;
}

export function ModelPickerPopover({
  providers,
  active,
  saving,
  placement = "up",
  onSelect,
  onClose,
  onOpenSettings,
}: ModelPickerPopoverProps) {
  const connectedProviders = providers.filter((p) => p.connected);
  const disconnectedProviders = providers.filter((p) => !p.connected);
  const activeMatch = findFamilyMatch(providers, active);

  const [railTab, setRailTab] = useState<"favorites" | ModelProvider>(activeMatch.providerId);
  const [query, setQuery] = useState("");
  const [favorites, setFavorites] = useState<readonly string[]>(() => loadFavorites());
  const [focusedKey, setFocusedKey] = useState<string | null>(activeMatch.family?.key ?? null);

  function toggleFavorite(key: string) {
    setFavorites((prev) => {
      const next = prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key];
      try {
        window.localStorage.setItem(FAV_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignore storage errors.
      }
      return next;
    });
  }

  const allConnectedFamilies = useMemo(
    () => connectedProviders.flatMap((p) => p.families),
    [connectedProviders],
  );

  const selectedProvider =
    railTab === "favorites"
      ? null
      : (providers.find((p) => p.id === railTab) ?? providers[0] ?? null);

  const visibleFamilies = useMemo(() => {
    const source =
      railTab === "favorites"
        ? allConnectedFamilies.filter((f) => favorites.includes(f.key))
        : (selectedProvider?.families ?? []);
    const q = query.trim().toLowerCase();
    return q
      ? source.filter(
          (f) => f.label.toLowerCase().includes(q) || f.defaultModelId.toLowerCase().includes(q),
        )
      : source;
  }, [railTab, allConnectedFamilies, favorites, selectedProvider, query]);

  const focusedFamily =
    visibleFamilies.find((f) => f.key === focusedKey) ??
    (activeMatch.family && visibleFamilies.some((f) => f.key === activeMatch.family?.key)
      ? activeMatch.family
      : visibleFamilies[0]) ??
    null;

  const focusedProvider = focusedFamily
    ? (providers.find((p) => p.id === focusedFamily.providerId) ?? null)
    : selectedProvider;

  const currentSpeed: SpeedMode = active?.speedMode ?? "standard";

  // Keyboard shortcuts: Cmd+1..Cmd+9 pick visible models directly while popover is open
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) {
        return;
      }
      const num = Number(e.key);
      if (num >= 1 && num <= 9) {
        const fam = visibleFamilies[num - 1];
        if (!fam) {
          return;
        }
        const prov = providers.find((p) => p.id === fam.providerId);
        if (prov?.connected) {
          e.preventDefault();
          const eff =
            fam.efforts.find((opt) => opt.effort === activeMatch.effort) ?? fam.efforts[0];
          void onSelect(prov, eff?.modelId ?? fam.defaultModelId, eff?.effort, currentSpeed);
        }
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [visibleFamilies, providers, activeMatch.effort, currentSpeed, onSelect]);

  function pickFamily(fam: ModelFamily, effortOverride?: ReasoningEffort) {
    const prov = providers.find((p) => p.id === fam.providerId);
    if (!prov?.connected) {
      return;
    }
    const desiredEffort = effortOverride ?? activeMatch.effort;
    const matched =
      fam.efforts.find((e) => e.effort === desiredEffort) ??
      fam.efforts.find((e) => e.effort === "medium") ??
      fam.efforts[0];
    void onSelect(prov, matched?.modelId ?? fam.defaultModelId, matched?.effort, currentSpeed);
  }

  function setSpeed(nextSpeed: SpeedMode) {
    const targetFam = focusedFamily ?? activeMatch.family;
    const prov = targetFam
      ? providers.find((p) => p.id === targetFam.providerId)
      : connectedProviders[0];
    if (!prov?.connected) {
      return;
    }
    const modelId = active?.model ?? targetFam?.defaultModelId ?? "";
    if (!modelId) {
      return;
    }
    void onSelect(prov, modelId, activeMatch.effort, nextSpeed);
  }

  const showReasoningPane =
    (railTab === "favorites" || Boolean(selectedProvider?.connected)) && Boolean(focusedFamily);

  return (
    <section
      aria-label="Choose model and reasoning effort"
      className={`fade-in absolute right-0 z-[var(--z-dropdown)] overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--bg)] shadow-[var(--shadow-pop)] ${
        placement === "down"
          ? "top-full mt-2 w-[min(560px,90vw)]"
          : "bottom-full mb-2 w-[min(560px,100%)]"
      }`}
    >
      <div className="flex min-h-[280px]">
        {/* Far-left vertical provider rail */}
        <div className="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-[var(--border)] bg-[var(--sidebar)] py-2">
          <button
            type="button"
            title="Favorite models"
            aria-pressed={railTab === "favorites"}
            onClick={() => {
              setRailTab("favorites");
              setQuery("");
            }}
            className={`relative flex h-8 w-8 items-center justify-center rounded-[8px] transition-colors duration-150 ${
              railTab === "favorites"
                ? "bg-[var(--accent-soft)] text-[var(--ink)]"
                : "text-[var(--muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            }`}
          >
            {railTab === "favorites" ? (
              <span
                aria-hidden="true"
                className="absolute top-1.5 bottom-1.5 -right-[6px] w-[2px] rounded-full bg-[var(--accent)]"
              />
            ) : null}
            <Star
              className={`h-4 w-4 ${railTab === "favorites" ? "fill-current" : ""}`}
              strokeWidth={1.75}
            />
          </button>

          <div className="my-0.5 h-px w-5 bg-[var(--border)]" />

          {connectedProviders.map((prov) => {
            const isTab = railTab === prov.id;
            return (
              <button
                key={prov.id}
                type="button"
                title={`${prov.name} · ${prov.statusLabel}`}
                aria-pressed={isTab}
                onClick={() => {
                  setRailTab(prov.id);
                  setQuery("");
                }}
                className={`relative flex h-8 w-8 items-center justify-center rounded-[8px] transition-colors duration-150 ${
                  isTab ? "bg-[var(--accent-soft)]" : "hover:bg-[var(--surface-hover)]"
                }`}
              >
                {isTab ? (
                  <span
                    aria-hidden="true"
                    className="absolute top-1.5 bottom-1.5 -right-[6px] w-[2px] rounded-full bg-[var(--accent)]"
                  />
                ) : null}
                <ProviderMark id={prov.id} size={17} />
              </button>
            );
          })}

          {connectedProviders.length > 0 && disconnectedProviders.length > 0 ? (
            <div className="my-0.5 h-px w-5 bg-[var(--border)]" />
          ) : null}

          {disconnectedProviders.map((prov) => {
            const isTab = railTab === prov.id;
            return (
              <button
                key={prov.id}
                type="button"
                title={`${prov.name} · ${prov.statusLabel}`}
                aria-pressed={isTab}
                onClick={() => {
                  setRailTab(prov.id);
                  setQuery("");
                }}
                className={`relative flex h-8 w-8 items-center justify-center rounded-[8px] opacity-40 transition-opacity duration-150 hover:opacity-80 ${
                  isTab ? "bg-[var(--surface-active)] opacity-90" : ""
                }`}
              >
                <ProviderMark id={prov.id} size={17} />
              </button>
            );
          })}

          {onOpenSettings ? (
            <button
              type="button"
              title="Add or manage providers"
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
              className="mt-auto flex h-7 w-7 items-center justify-center rounded-[7px] text-[var(--muted)] transition-colors duration-150 hover:bg-[var(--surface-hover)] hover:text-[var(--ink)]"
            >
              <Plus className="h-3.5 w-3.5" />
            </button>
          ) : null}
        </div>

        {/* Middle pane: searchable model families */}
        <div className="flex min-w-0 flex-1 flex-col">
          <div className="flex items-center gap-2 border-b border-[var(--border)] px-3 py-2 focus-within:border-[var(--accent)]">
            <Search aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-[var(--muted)]" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search models…"
              aria-label="Search models"
              className="min-w-0 flex-1 bg-transparent text-[13px] outline-none placeholder:text-[var(--faint)]"
            />
          </div>

          <div className="max-h-[268px] flex-1 overflow-y-auto p-1.5">
            {railTab !== "favorites" && selectedProvider && !selectedProvider.connected ? (
              <div className="space-y-2 p-3 text-[12.5px]">
                <div className="font-medium text-[var(--ink)]">
                  {selectedProvider.name} is not connected
                </div>
                <p className="text-[var(--muted)]">{selectedProvider.statusLabel}.</p>
                {onOpenSettings ? (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenSettings();
                    }}
                    className="font-medium text-[var(--ink)] underline-offset-2 hover:underline"
                  >
                    Open provider settings →
                  </button>
                ) : null}
              </div>
            ) : visibleFamilies.length > 0 ? (
              <ul className="space-y-0.5">
                {visibleFamilies.map((fam, idx) => {
                  const isActive = activeMatch.family?.key === fam.key;
                  const isFocused = focusedFamily?.key === fam.key;
                  const isFav = favorites.includes(fam.key);
                  return (
                    <li
                      key={fam.key}
                      onMouseEnter={() => setFocusedKey(fam.key)}
                      className={`group flex items-center gap-1 rounded-[7px] pr-1.5 transition-colors duration-150 ${
                        isActive
                          ? "bg-[var(--accent-soft)] text-[var(--ink)]"
                          : isFocused
                            ? "bg-[var(--surface-hover)] text-[var(--ink)]"
                            : "text-[var(--ink)] hover:bg-[var(--surface-hover)]"
                      }`}
                    >
                      <button
                        type="button"
                        disabled={saving}
                        onFocus={() => setFocusedKey(fam.key)}
                        onClick={() => pickFamily(fam)}
                        className="flex min-w-0 flex-1 items-center gap-2 px-2.5 py-1.5 text-left"
                      >
                        <ProviderMark id={fam.providerId} size={15} />
                        <span className="truncate text-[13px] font-medium">{fam.label}</span>
                        {isActive ? (
                          <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink)]" />
                        ) : null}
                      </button>
                      <button
                        type="button"
                        title={isFav ? "Remove favorite" : "Pin favorite"}
                        aria-label={isFav ? `Unstar ${fam.label}` : `Star ${fam.label}`}
                        onClick={() => toggleFavorite(fam.key)}
                        className={`shrink-0 rounded p-1 transition-opacity duration-150 ${
                          isFav
                            ? "text-[var(--accent-ink)] opacity-100"
                            : "text-[var(--muted)] opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-[var(--ink)]"
                        }`}
                      >
                        <Star className={`h-3.5 w-3.5 ${isFav ? "fill-current" : ""}`} />
                      </button>
                      {idx < 9 ? (
                        <kbd className="tabular-nums shrink-0 rounded-[4px] bg-[var(--surface-subtle)] px-1 py-0.5 text-[10.5px] text-[var(--muted)]">
                          ⌘{idx + 1}
                        </kbd>
                      ) : null}
                    </li>
                  );
                })}
              </ul>
            ) : (
              <p className="px-3 py-6 text-[12.5px] text-[var(--muted)]">
                {railTab === "favorites" ? "Star any model to pin it here." : "No matching models."}
              </p>
            )}
          </div>
        </div>

        {/* Right pane: granular Reasoning Effort selector */}
        {showReasoningPane && focusedFamily ? (
          <div className="flex w-[184px] shrink-0 flex-col border-l border-[var(--border)]">
            <div className="flex items-baseline justify-between gap-2 border-b border-[var(--border)] px-3 py-2 text-[12px]">
              <span className="font-medium text-[var(--muted)]">Reasoning</span>
              <span className="truncate text-[var(--faint)]">{focusedFamily.shortLabel}</span>
            </div>
            <div className="flex-1 p-1.5">
              {focusedFamily.efforts.length > 0 ? (
                <ul className="space-y-0.5">
                  {focusedFamily.efforts.map((opt) => {
                    const isCurrent =
                      activeMatch.family?.key === focusedFamily.key &&
                      activeMatch.effort === opt.effort;
                    return (
                      <li key={opt.effort}>
                        <button
                          type="button"
                          disabled={saving || !focusedProvider?.connected}
                          onClick={() => pickFamily(focusedFamily, opt.effort)}
                          className={`flex w-full items-center justify-between gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[13px] transition-colors duration-150 ${
                            isCurrent
                              ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                              : "text-[var(--ink)] hover:bg-[var(--surface-hover)]"
                          }`}
                        >
                          <span>{opt.label}</span>
                          {isCurrent ? (
                            <Check className="h-3.5 w-3.5 shrink-0 text-[var(--ink)]" />
                          ) : null}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : (
                <p className="px-2.5 py-2 text-[12px] text-[var(--muted)]">
                  Uses model default reasoning.
                </p>
              )}
            </div>
          </div>
        ) : null}
      </div>

      {/* Bottom footer bar: Standard / Fast speed toggle + Provider settings */}
      <div className="flex items-center justify-between gap-3 border-t border-[var(--border)] bg-[var(--sidebar)] px-2.5 py-2">
        <fieldset className="inline-flex rounded-[7px] border border-[var(--border)] bg-[var(--bg)] p-0.5 text-[12px]">
          <legend className="sr-only">Speed mode</legend>
          <button
            type="button"
            disabled={saving}
            aria-pressed={currentSpeed === "standard"}
            onClick={() => setSpeed("standard")}
            className={`rounded-[5px] px-2.5 py-0.5 transition-colors duration-150 ${
              currentSpeed === "standard"
                ? "bg-[var(--surface-active)] font-medium text-[var(--ink)]"
                : "text-[var(--muted)] hover:text-[var(--ink)]"
            }`}
          >
            Standard
          </button>
          <button
            type="button"
            disabled={saving}
            aria-pressed={currentSpeed === "fast"}
            onClick={() => setSpeed("fast")}
            className={`inline-flex items-center gap-1 rounded-[5px] px-2.5 py-0.5 transition-colors duration-150 ${
              currentSpeed === "fast"
                ? "bg-[var(--accent-soft)] font-medium text-[var(--ink)]"
                : "text-[var(--muted)] hover:text-[var(--ink)]"
            }`}
          >
            <Zap className="h-3 w-3" />
            Fast
          </button>
        </fieldset>

        <div className="flex items-center gap-3 text-[11.5px] text-[var(--muted)]">
          {selectedProvider ? (
            <span className="hidden truncate sm:inline">{selectedProvider.statusLabel}</span>
          ) : null}
          {onOpenSettings ? (
            <button
              type="button"
              onClick={() => {
                onClose();
                onOpenSettings();
              }}
              className="shrink-0 font-medium text-[var(--ink-secondary)] hover:text-[var(--ink)]"
            >
              Provider settings
            </button>
          ) : null}
        </div>
      </div>
    </section>
  );
}
