interface SparklineProps {
  readonly series: readonly number[];
  readonly label: string;
  readonly width?: number;
  readonly height?: number;
  readonly className?: string;
}

export function Sparkline({
  series,
  label,
  width = 280,
  height = 56,
  className = "h-14 w-full",
}: SparklineProps) {
  if (series.length < 2) {
    return null;
  }
  const min = Math.min(...series);
  const max = Math.max(...series);
  const span = max - min || 1;
  const stepX = width / (series.length - 1);
  const y = (v: number) => height - 2 - ((v - min) / span) * (height - 6);

  const stepPath = series
    .map((v, i) =>
      i === 0 ? `M0 ${y(v).toFixed(1)}` : `H${(i * stepX).toFixed(1)} V${y(v).toFixed(1)}`,
    )
    .join(" ");

  return (
    <svg
      role="img"
      aria-label={label}
      viewBox={`0 0 ${width} ${height}`}
      preserveAspectRatio="none"
      className={`overflow-visible ${className}`}
    >
      <path d={`${stepPath} V${height} H0 Z`} fill="var(--accent-soft)" />
      <path
        d={stepPath}
        fill="none"
        stroke="var(--accent)"
        strokeWidth="1.25"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}
