import type { WireBusEvent } from "../../api/controlPlane";
import { PageHeader } from "../../components/PageHeader";

export function ActivityView({ events }: { readonly events: readonly WireBusEvent[] }) {
  return (
    <div className="mx-auto w-full max-w-[1080px] px-4 py-8 sm:px-8">
      <PageHeader
        title="Activity"
        description="Latest workspace events received in this session."
      />
      <ul className="mt-6 divide-y divide-[var(--border)]">
        {events.map((event) => (
          <li key={event.seq}>
            <details>
              <summary className="cursor-pointer py-3 text-[13px]">
                <span className="tabular-nums mr-4 text-[var(--muted)]">
                  {new Date(event.timestampMs).toLocaleString()}
                </span>
                <span className="font-medium break-all">{event.topic}</span>
              </summary>
              <pre className="max-h-72 overflow-auto rounded-lg bg-[var(--surface-subtle)] p-3 text-[12px]">
                {JSON.stringify(event.payload, null, 2)}
              </pre>
            </details>
          </li>
        ))}
      </ul>
      {!events.length && <p className="text-[13px] text-[var(--muted)]">No events yet.</p>}
    </div>
  );
}
