import geminiColor from "@lobehub/icons-static-svg/icons/gemini-color.svg?url";
import openai from "@lobehub/icons-static-svg/icons/openai.svg?url";
import openrouterColor from "@lobehub/icons-static-svg/icons/openrouter-color.svg?url";
import type { ReactNode } from "react";
import {
  type SimpleIcon,
  siAirtable,
  siAnthropic,
  siDatadog,
  siGithub,
  siGmail,
  siGoogle,
  siGooglecalendar,
  siGoogledrive,
  siHubspot,
  siLinear,
  siModelcontextprotocol,
  siNotion,
  siOllama,
  siPosthog,
  siResend,
  siSentry,
  siStripe,
} from "simple-icons";
import daytonaLogo from "../assets/logos/daytona.svg?url";
import e2bLogo from "../assets/logos/e2b.svg?url";
import modalLogo from "../assets/logos/modal.svg?url";
import slackLogo from "../assets/logos/slack.svg?url";

export type ProviderLogoId =
  | "local-container"
  | "e2b"
  | "modal"
  | "daytona"
  | "http-microvm"
  | "remote-runner"
  | "anthropic"
  | "openai"
  | "gemini"
  | "ollama"
  | "openrouter"
  | "slack"
  | "github"
  | "google"
  | "gmail"
  | "gcal"
  | "gdrive"
  | "teams"
  | "linear"
  | "notion"
  | "airtable"
  | "stripe"
  | "sentry"
  | "datadog"
  | "posthog"
  | "hubspot"
  | "resend"
  | "mcp";

const stroke = {
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 1.7,
  strokeLinecap: "round",
  strokeLinejoin: "round",
} as const;

// Official full-color SVG assets bundled locally (no external CDN dependency).
const ASSET_URLS: Partial<Record<ProviderLogoId, string>> = {
  e2b: e2bLogo,
  modal: modalLogo,
  daytona: daytonaLogo,
  slack: slackLogo,
  openai,
  gemini: geminiColor,
  openrouter: openrouterColor,
};

// Official single-path brand marks with authentic brand colors from simple-icons.
const BRAND_ICONS: Partial<Record<ProviderLogoId, SimpleIcon>> = {
  anthropic: siAnthropic,
  ollama: siOllama,
  github: siGithub,
  google: siGoogle,
  gmail: siGmail,
  gcal: siGooglecalendar,
  gdrive: siGoogledrive,
  linear: siLinear,
  notion: siNotion,
  airtable: siAirtable,
  stripe: siStripe,
  sentry: siSentry,
  datadog: siDatadog,
  posthog: siPosthog,
  hubspot: siHubspot,
  resend: siResend,
  mcp: siModelcontextprotocol,
};

// Clean neutral glyphs for generic/self-hosted runtimes without a brand mark.
const GLYPHS: Partial<Record<ProviderLogoId, ReactNode>> = {
  "local-container": (
    <g {...stroke}>
      <path d="M12 3 20 7.5v9L12 21l-8-4.5v-9z" />
      <path d="M4 7.5 12 12l8-4.5M12 12v9" />
    </g>
  ),
  "http-microvm": (
    <g {...stroke}>
      <rect x="6" y="6" width="12" height="12" rx="2" />
      <path d="M9 3v3M15 3v3M9 18v3M15 18v3M3 9h3M3 15h3M18 9h3M18 15h3" />
    </g>
  ),
  "remote-runner": (
    <g {...stroke}>
      <rect x="3" y="5" width="13" height="14" rx="2" />
      <path d="M11 12h10M17 8l4 4-4 4" />
    </g>
  ),
  teams: (
    <g {...stroke}>
      <circle cx="16.5" cy="6.5" r="2.5" />
      <path d="M14 11h5a2 2 0 0 1 2 2v3a3 3 0 0 1-5 2" />
      <rect x="3" y="7" width="11" height="11" rx="2" />
      <path d="M6 10h5M8.5 10v5.5" />
    </g>
  ),
};

export function ProviderMark({
  id,
  size = 18,
}: { readonly id: ProviderLogoId; readonly size?: number }) {
  const assetUrl = ASSET_URLS[id];
  if (assetUrl) {
    return (
      <img
        src={assetUrl}
        alt=""
        aria-hidden="true"
        width={size}
        height={size}
        className="shrink-0 object-contain"
        style={{ width: size, height: size }}
      />
    );
  }
  const icon = BRAND_ICONS[id];
  if (icon) {
    return (
      <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" className="shrink-0">
        <path d={icon.path} fill={`#${icon.hex}`} />
      </svg>
    );
  }
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" className="shrink-0">
      {GLYPHS[id]}
    </svg>
  );
}

export function ProviderLogo({
  id,
  selected = false,
}: { readonly id: ProviderLogoId; readonly selected?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-[8px] border transition-[border-color,background-color,color] duration-150 ${
        selected
          ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-ink)]"
          : "border-[var(--border)] bg-[var(--bg)] text-[var(--ink-secondary)]"
      }`}
    >
      <ProviderMark id={id} size={18} />
    </span>
  );
}
