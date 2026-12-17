import horizonMark from "../assets/logos/horizon-mark.png";

export interface HorizonLogoProps {
  readonly size?: number;
  readonly variant?: "mark" | "tile";
  readonly className?: string;
}

/**
 * Horizon brand mark — painterly paper-mosaic "H + paper plane" emblem.
 *
 * Asset path: `apps/workbench/src/assets/logos/horizon-mark.png`
 */
export function HorizonLogo({ size = 24, variant = "mark", className = "" }: HorizonLogoProps) {
  if (variant === "tile") {
    const inner = Math.round(size * 0.72);
    const radius = size >= 48 ? 14 : size >= 32 ? 10 : 8;
    return (
      <span
        style={{ width: size, height: size, borderRadius: radius }}
        className={`glass-panel inline-flex shrink-0 items-center justify-center border border-[var(--border-chrome)] ${className}`}
      >
        <img
          src={horizonMark}
          alt=""
          aria-hidden="true"
          width={inner}
          height={inner}
          draggable={false}
          decoding="async"
          className="h-auto w-auto select-none object-contain"
          style={{ width: inner, height: inner }}
        />
      </span>
    );
  }

  return (
    <img
      src={horizonMark}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      draggable={false}
      decoding="async"
      className={`shrink-0 select-none object-contain ${className}`}
      style={{ width: size, height: size }}
    />
  );
}
