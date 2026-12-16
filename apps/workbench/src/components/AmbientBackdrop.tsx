import { useCallback, useEffect, useState } from "react";
// SWAP HOOK: Replace sea.jpg / autumn.jpg in apps/workbench/src/assets/backdrops/ to update artwork.
import autumnBackdrop from "../assets/backdrops/autumn.jpg";
import seaBackdrop from "../assets/backdrops/sea.jpg";

export type BackdropPreset = "sea" | "autumn" | "none";

export const BACKDROP_STORAGE_KEY = "horizon.appearance.backdrop";
const BACKDROP_EVENT = "horizon:backdrop-change";

export interface BackdropOption {
  readonly id: BackdropPreset;
  readonly label: string;
  readonly shortLabel: string;
  readonly detail: string;
  readonly src?: string;
}

export const BACKDROP_OPTIONS: readonly BackdropOption[] = [
  {
    id: "sea",
    label: "Coastal Sea",
    shortLabel: "Sea",
    detail: "Airy morning shoreline watercolor",
    src: seaBackdrop,
  },
  {
    id: "autumn",
    label: "Golden Autumn",
    shortLabel: "Autumn",
    detail: "Warm orchard meadow watercolor",
    src: autumnBackdrop,
  },
  {
    id: "none",
    label: "Clean White",
    shortLabel: "Clean",
    detail: "Pure neutral studio chrome",
  },
];

function isBackdropPreset(raw: unknown): raw is BackdropPreset {
  return raw === "sea" || raw === "autumn" || raw === "none";
}

export function readStoredBackdrop(): BackdropPreset {
  try {
    const stored = localStorage.getItem(BACKDROP_STORAGE_KEY);
    if (isBackdropPreset(stored)) {
      return stored;
    }
  } catch {
    // Storage unavailable (private window / tests)
  }
  return "sea";
}

export function writeStoredBackdrop(preset: BackdropPreset): void {
  try {
    localStorage.setItem(BACKDROP_STORAGE_KEY, preset);
  } catch {
    // Ignore storage quota or private-mode restrictions
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent<BackdropPreset>(BACKDROP_EVENT, { detail: preset }));
  }
}

export function useBackdropPreference(): readonly [BackdropPreset, (next: BackdropPreset) => void] {
  const [preset, setPresetState] = useState<BackdropPreset>(() => readStoredBackdrop());

  useEffect(() => {
    const onCustom = (event: Event) => {
      const custom = event as CustomEvent<BackdropPreset>;
      if (isBackdropPreset(custom.detail)) {
        setPresetState(custom.detail);
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === BACKDROP_STORAGE_KEY && isBackdropPreset(event.newValue)) {
        setPresetState(event.newValue);
      }
    };
    window.addEventListener(BACKDROP_EVENT, onCustom);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(BACKDROP_EVENT, onCustom);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setPreset = useCallback((next: BackdropPreset) => {
    setPresetState(next);
    writeStoredBackdrop(next);
  }, []);

  return [preset, setPreset] as const;
}

const ARTWORK_BY_PRESET: Readonly<Record<Exclude<BackdropPreset, "none">, string>> = {
  sea: seaBackdrop,
  autumn: autumnBackdrop,
};

/**
 * Non-interactive desktop outer-frame watercolor backdrop.
 * Renders strictly behind the floating workspace surface (`z-0`, `pointer-events-none`)
 * so the painterly foliage and shoreline softly frame the window edges and translucent
 * sidebar while the inner pure-white canvas preserves 100% contrast.
 */
export function AmbientBackdrop({ preset }: { readonly preset: BackdropPreset }) {
  if (preset === "none") {
    return null;
  }

  const src = ARTWORK_BY_PRESET[preset];

  return (
    <div
      aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none bg-[var(--sidebar)]"
    >
      <img
        src={src}
        alt=""
        decoding="async"
        className="h-full w-full object-cover object-left-bottom opacity-90 transition-opacity duration-200"
      />
      {/* Whisper luminosity wash so outer frame chrome stays calm and never muddies text */}
      <div className="absolute inset-0 bg-[var(--bg)]/18" />
    </div>
  );
}
