import type { GoalAction } from "./goals.js";

export interface ChatMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
}

/** Only a proposal. Nothing runs until the person confirms it. */
export type ChatSuggestion =
  | { readonly kind: "create"; readonly objective: string }
  | {
      readonly kind: "action";
      readonly goalId: string;
      readonly action: Exclude<GoalAction, "approve" | "cancel">;
      readonly feedback?: string;
    };

export interface ChatReply {
  readonly text: string;
  readonly suggestion?: ChatSuggestion;
}
