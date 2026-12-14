import type { ReactNode } from "react";

export function SettingRow({
  title,
  detail,
  children,
}: {
  readonly title: string;
  readonly detail?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid grid-cols-1 gap-2 py-3 sm:grid-cols-[240px_minmax(0,1fr)] sm:gap-6">
      <div>
        <div className="text-[13px] text-[var(--ink)]">{title}</div>
        {detail ? (
          <div className="text-[12px] leading-[1.4] text-[var(--muted)]">{detail}</div>
        ) : null}
      </div>
      <div className="flex items-center">{children}</div>
    </div>
  );
}
