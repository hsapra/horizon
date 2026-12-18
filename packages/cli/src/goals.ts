import { parseArgs } from "node:util";
import { goalActions } from "@horizon/core";

export const goalUsage = `horizon create "<objective>"
horizon goals
horizon goal <id> <${goalActions.join("|")}> --revision N [--feedback "<revision request>"]`;

export async function runGoalCommand(
  command: "create" | "goals" | "goal",
  args: string[],
  fetchImpl = fetch,
): Promise<string> {
  let path = "/api/goals";
  let body: string | undefined;
  if (command === "create") {
    const { positionals } = parseArgs({ args, allowPositionals: true });
    const objective = positionals.join(" ").trim();
    if (!objective) throw new Error(goalUsage);
    body = JSON.stringify({ objective });
  } else if (command === "goal") {
    const { positionals, values } = parseArgs({
      args,
      allowPositionals: true,
      options: { revision: { type: "string" }, feedback: { type: "string" } },
    });
    const [id, action] = positionals;
    const revision = Number(values.revision);
    if (
      positionals.length !== 2 ||
      !id ||
      id === "." ||
      id === ".." ||
      !goalActions.some((name) => name === action) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (values.feedback !== undefined && action !== "revise")
    )
      throw new Error(goalUsage);
    path += `/${encodeURIComponent(id)}/${action}`;
    body = JSON.stringify({ revision, feedback: values.feedback });
  } else if (args.length) {
    throw new Error(goalUsage);
  }

  const token = process.env.HORIZON_ADMIN_TOKEN?.trim() || process.env.HORIZON_TOKEN?.trim();
  if (!token) throw new Error("Set HORIZON_ADMIN_TOKEN or HORIZON_TOKEN to access goals.");
  const url = new URL(process.env.HORIZON_URL ?? "http://127.0.0.1:4310");
  const local = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    !(url.protocol === "https:" || (url.protocol === "http:" && local))
  ) {
    throw new Error("Use HTTPS or a loopback HTTP address without credentials for HORIZON_URL.");
  }
  const response = await fetchImpl(url.origin + path, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body,
    redirect: "error",
  }).catch(() => {
    throw new Error(
      "Could not reach Horizon. Check HORIZON_URL and run `horizon goals` to confirm state.",
    );
  });
  if (!response.ok) {
    throw new Error(
      `Goal request failed (HTTP ${response.status}).${response.status === 409 ? " Run `horizon goals` to check the revision." : ""}`,
    );
  }
  const result: unknown = await response.json().catch(() => {
    throw new Error("Expected a JSON response from Horizon.");
  });
  return JSON.stringify(result, null, 2).replaceAll(token, "[redacted]");
}
