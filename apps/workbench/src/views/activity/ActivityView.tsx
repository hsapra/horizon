import type {
  BoundaryAuditEntry,
  Crew,
  DecisionRecord,
  GlobalBusEvent,
  ProceduralRule,
} from "@horizon/core";
import { useState } from "react";
import { PageHeader } from "../../components/PageHeader";
import { Tabs } from "../../components/Tabs";
import { BoundariesPanel } from "./BoundariesPanel";
import { EventBusPanel } from "./EventBusPanel";
import { LedgerPanel, MemoryPanel } from "./RecordsPanels";

type ActivityTab = "bus" | "handoffs" | "ledger" | "memory";

interface ActivityViewProps {
  readonly crews: readonly Crew[];
  readonly events: readonly GlobalBusEvent[];
  readonly audits: readonly BoundaryAuditEntry[];
  readonly ledger: readonly DecisionRecord[];
  readonly memory: readonly ProceduralRule[];
  readonly onProbe: () => void;
}

export function ActivityView(props: ActivityViewProps) {
  const [tab, setTab] = useState<ActivityTab>("bus");
  return (
    <div className="mx-auto w-full max-w-[1080px] px-8 pt-8 pb-16">
      <PageHeader
        title="Activity"
        description="Everything every crew did, live: the global event bus, cross-crew handoffs, decisions, and the rules they learned."
      />
      <div className="glass-sheet mt-6">
        <Tabs
          label="Activity sections"
          active={tab}
          onChange={setTab}
          tabs={[
            { id: "bus", label: "Event bus", count: props.events.length },
            { id: "handoffs", label: "Handoffs", count: props.audits.length },
            { id: "ledger", label: "Decisions", count: props.ledger.length },
            { id: "memory", label: "Memory", count: props.memory.length },
          ]}
        />
        <div className="mt-6">
          {tab === "bus" ? <EventBusPanel events={props.events} onProbe={props.onProbe} /> : null}
          {tab === "handoffs" ? (
            <BoundariesPanel crews={props.crews} audits={props.audits} />
          ) : null}
          {tab === "ledger" ? <LedgerPanel records={props.ledger} /> : null}
          {tab === "memory" ? <MemoryPanel rules={props.memory} /> : null}
        </div>
      </div>
    </div>
  );
}
