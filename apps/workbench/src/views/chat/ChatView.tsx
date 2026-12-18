import type { ChatMessage, ChatSuggestion, Goal } from "@horizon/core";
import type { ControlPlane } from "../../api/controlPlane";
import type { GoalViewer } from "../home/GoalCard";

export interface ChatEntry extends ChatMessage {
  readonly id: string;
  readonly suggestion?: ChatSuggestion;
  readonly failed?: boolean;
}

export interface ChatViewProps {
  readonly goals: readonly Goal[];
  readonly api: ControlPlane;
  readonly viewer: GoalViewer;
  readonly messages: readonly ChatEntry[];
  readonly onMessagesChange: (
    update: (current: readonly ChatEntry[]) => readonly ChatEntry[],
  ) => void;
  readonly onRefresh: () => void;
  readonly onOpenCrew: (goalId: string) => void;
}

export function ChatView(_props: ChatViewProps) {
  return (
    <div className="mx-auto w-full max-w-[1120px] px-4 pt-6 pb-16 sm:px-8 sm:pt-8">
      <h1 className="text-[19px] font-semibold tracking-[-0.01em]">Chat</h1>
    </div>
  );
}
