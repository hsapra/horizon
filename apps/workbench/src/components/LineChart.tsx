import { type KeyboardEvent, useEffect, useRef, useState } from "react";

export interface LinePoint {
  readonly label: string;
  readonly value: number;
  readonly note?: string;
}

interface LineChartProps {
  readonly points: readonly LinePoint[];
  readonly label: string;
  readonly format: (value: number) => string;
  readonly target?: number;
  readonly targetLabel?: string;
  readonly minValue?: number;
  readonly maxValue?: number;
  readonly height?: number;
  readonly selectedIndex?: number;
  readonly onSelectIndex?: (index: number) => void;
}

const PAD_RIGHT = 8;
const PAD_TOP = 10;
const PAD_BOTTOM = 22;

export function LineChart({
  points,
  label,
  format,
  target,
  targetLabel,
  minValue,
  maxValue,
  height = 180,
  selectedIndex,
  onSelectIndex,
}: LineChartProps) {
  // Match the SVG coordinate system to CSS pixels so axes stay readable
  // when the card changes columns or the sidebar collapses.
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(480);
  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry?.contentRect.width) setWidth(Math.round(entry.contentRect.width));
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);
  const [hovered, setHovered] = useState<number | null>(null);
  if (points.length < 2) {
    return null;
  }

  const values = points.map((p) => p.value);
  const lo = Math.min(...values, target ?? Number.POSITIVE_INFINITY);
  const hi = Math.max(...values, target ?? Number.NEGATIVE_INFINITY);
  const pad = (hi - lo) * 0.12 || 1;
  const rawMin = minValue !== undefined ? Math.max(minValue, lo - pad) : lo - pad;
  const rawMax = maxValue !== undefined ? Math.min(maxValue, hi + pad) : hi + pad;
  const min = rawMax > rawMin ? rawMin : (minValue ?? rawMin - 1);
  const max = rawMax > min ? rawMax : Math.max(maxValue ?? min + 1, min + 1);
  const plotH = height - PAD_TOP - PAD_BOTTOM;
  const rawTicks = [0, 1, 2, 3].map((t) => min + ((max - min) * t) / 3);
  const seenLabels = new Set<string>();
  const ticks = rawTicks.filter((t) => {
    const formatted = format(t);
    if (seenLabels.has(formatted)) {
      return false;
    }
    seenLabels.add(formatted);
    return true;
  });
  // Leave room for units and sub-cent readings in the axis labels.
  const plotLeft = Math.max(44, ...ticks.map((t) => 8 + format(t).length * 7));
  const x = (i: number) => plotLeft + (i / (points.length - 1)) * (width - plotLeft - PAD_RIGHT);
  const y = (v: number) => PAD_TOP + (1 - (v - min) / (max - min)) * plotH;
  const xy = points.map((p, i) => [x(i), y(p.value)] as const);
  const line = xy.map(([left, top]) => `${left},${top}`).join(" ");
  const color = "var(--accent)";
  const pinned =
    selectedIndex !== undefined
      ? Math.min(points.length - 1, Math.max(0, selectedIndex))
      : points.length - 1;
  const shown = Math.min(hovered ?? pinned, points.length - 1);
  const point = points[shown];
  const prev = points[shown - 1];
  const change = point && prev ? point.value - prev.value : 0;

  function indexFromClientX(clientX: number, rect: DOMRect): number {
    const ratio = ((clientX - rect.left) / rect.width) * width;
    const t = (ratio - plotLeft) / (width - plotLeft - PAD_RIGHT);
    return Math.round(Math.min(1, Math.max(0, t)) * (points.length - 1));
  }

  function onKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      const step = event.key === "ArrowLeft" ? -1 : 1;
      const next = Math.min(points.length - 1, Math.max(0, shown + step));
      setHovered(next);
      onSelectIndex?.(next);
    }
  }

  const tooltipLeftPct = Math.min(82, Math.max(18, (x(shown) / width) * 100));

  return (
    <div
      ref={container}
      role="slider"
      tabIndex={0}
      aria-label={label}
      aria-valuemin={lo}
      aria-valuemax={hi}
      aria-valuenow={point?.value ?? 0}
      aria-valuetext={point ? `${point.label}: ${format(point.value)}` : undefined}
      onKeyDown={onKey}
      onBlur={() => setHovered(null)}
      onMouseLeave={() => setHovered(null)}
      onMouseMove={(e) => {
        setHovered(indexFromClientX(e.clientX, e.currentTarget.getBoundingClientRect()));
      }}
      onClick={(e) => {
        const idx = indexFromClientX(e.clientX, e.currentTarget.getBoundingClientRect());
        setHovered(idx);
        onSelectIndex?.(idx);
      }}
      className={`relative rounded-[8px] outline-none focus-visible:ring-2 focus-visible:ring-[var(--ring)] ${onSelectIndex ? "cursor-pointer" : ""}`}
    >
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="block w-full"
        style={{ height }}
        aria-hidden="true"
      >
        {ticks.map((t) => (
          <g key={t}>
            <line
              x1={plotLeft}
              x2={width - PAD_RIGHT}
              y1={y(t)}
              y2={y(t)}
              stroke="var(--border)"
              strokeDasharray="3 5"
            />
            <text
              x={plotLeft - 8}
              y={y(t) + 3.5}
              textAnchor="end"
              className="tabular-nums fill-[var(--muted)] text-[11px]"
            >
              {format(t)}
            </text>
          </g>
        ))}
        {(width - plotLeft < 260
          ? [points.length - 1]
          : points.length === 2 || width - plotLeft < 430
            ? [0, points.length - 1]
            : [0, Math.floor((points.length - 1) / 2), points.length - 1]
        ).map((i) => (
          <text
            key={i}
            x={x(i)}
            y={height - 6}
            textAnchor={i === 0 ? "start" : i === points.length - 1 ? "end" : "middle"}
            className="fill-[var(--muted)] text-[11px]"
          >
            {points[i]?.label}
          </text>
        ))}
        {target !== undefined ? (
          <g>
            <line
              x1={plotLeft}
              x2={width - PAD_RIGHT}
              y1={y(target)}
              y2={y(target)}
              stroke="var(--ink-secondary)"
              strokeDasharray="5 4"
              strokeWidth="1"
            />
            <text
              x={plotLeft + 4}
              y={y(target) - 5}
              textAnchor="start"
              className="fill-[var(--ink-secondary)] text-[11px]"
            >
              Target {targetLabel ?? format(target)}
            </text>
          </g>
        ) : null}
        {points.length > 2 && (
          <polyline
            points={line}
            fill="none"
            stroke={color}
            strokeWidth="2"
            strokeLinejoin="round"
          />
        )}
        {xy.map(([cx, cy]) => (
          <circle key={cx} cx={cx} cy={cy} r="3" fill={color} />
        ))}
        {point ? (
          <g>
            {hovered !== null || selectedIndex !== undefined ? (
              <line
                x1={x(shown)}
                x2={x(shown)}
                y1={PAD_TOP}
                y2={PAD_TOP + plotH}
                stroke="var(--border-strong)"
                strokeDasharray="3 3"
              />
            ) : null}
            <circle
              cx={x(shown)}
              cy={y(point.value)}
              r="4.5"
              fill={color}
              stroke="var(--bg)"
              strokeWidth="2"
            />
          </g>
        ) : null}
      </svg>
      {hovered !== null && point ? (
        <div
          className="pointer-events-none absolute top-0 z-[var(--z-dropdown)] max-w-[260px] -translate-x-1/2 rounded-[8px] border border-[var(--border)] bg-[var(--bg)] px-2.5 py-1.5 shadow-[var(--shadow-pop)]"
          style={{ left: `${tooltipLeftPct}%` }}
        >
          <div className="text-[11.5px] text-[var(--muted)]">{point.label}</div>
          <div className="tabular-nums flex items-baseline gap-2 text-[13px] font-medium text-[var(--ink)]">
            {format(point.value)}
            {prev ? (
              <span className="text-[11.5px] font-normal text-[var(--muted)]">
                {change >= 0 ? "+" : "−"}
                {format(Math.abs(change))}
              </span>
            ) : null}
          </div>
          {point.note ? (
            <p className="mt-1 line-clamp-2 text-[11.5px] leading-[1.4] text-[var(--ink-secondary)]">
              {point.note}
            </p>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
