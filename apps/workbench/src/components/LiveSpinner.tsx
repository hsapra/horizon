export function LiveSpinner({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 16 16"
      className="spin-slow mt-[3px] shrink-0 text-[var(--live)]"
    >
      <circle
        cx="8"
        cy="8"
        r="6"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeDasharray="2.2 2.2"
        strokeLinecap="round"
      />
    </svg>
  );
}
