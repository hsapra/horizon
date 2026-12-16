import type { IncomingMessage, ServerResponse } from "node:http";
import {
  type WorkspaceChatMode,
  runWorkspaceChat,
  sanitizeWorkspaceChatAttachments,
  sanitizeWorkspaceChatHistory,
} from "../workspace-chat.js";
import { type RouteContext, readJson, requireRole, sendJson } from "./context.js";

export async function handleChatRoutes(
  ctx: RouteContext,
  req: IncomingMessage,
  res: ServerResponse,
  method: string,
  path: string,
): Promise<boolean> {
  if (method !== "POST" || path !== "/api/chat") {
    return false;
  }

  const caller = requireRole(ctx, req, res, ["admin", "builder", "member"]);
  if (!caller) {
    return true;
  }

  const body = await readJson(req);
  const message = typeof body.message === "string" ? body.message.trim() : "";
  if (!message) {
    sendJson(res, 400, { error: "empty_message", message: "Message is required." });
    return true;
  }

  const crewId = typeof body.crewId === "string" && body.crewId.trim() ? body.crewId.trim() : null;
  const mode: WorkspaceChatMode =
    body.mode === "guide" || body.mode === "configure" ? body.mode : "inspect";
  const history = sanitizeWorkspaceChatHistory(body.history);
  const attachments = sanitizeWorkspaceChatAttachments(body.attachments);

  const result = await runWorkspaceChat(ctx, {
    message,
    crewId,
    mode,
    history,
    attachments,
    caller,
  });

  if (!result.ok) {
    sendJson(res, result.status, result);
    return true;
  }

  sendJson(res, 200, result);
  return true;
}
