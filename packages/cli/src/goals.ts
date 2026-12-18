import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { goalActions, parseGoalBudgetUsd } from "@horizon/core";

export const goalUsage = `horizon create "<objective>"
horizon goals
horizon goal <id> <${goalActions.join("|")}> --revision N [--feedback "<revision request>"]
horizon goal <id> approve --revision N [--budget-usd <total including discovery>]
horizon goal <id> reconcile --owner <owner> --key <operation> --input-hash <hash> --attest-claude-receipt <file> [--data-dir <dir>]`;

async function reconcile(args: string[]) {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      owner: { type: "string" },
      key: { type: "string" },
      "input-hash": { type: "string" },
      "attest-claude-receipt": { type: "string" },
      "data-dir": { type: "string" },
    },
  });
  const [id, action] = positionals;
  const { owner, key, "input-hash": hash, "attest-claude-receipt": file } = values;
  if (positionals.length !== 2 || action !== "reconcile" || !id || !owner || !key || !hash || !file)
    throw new Error(goalUsage);

  const dir = values["data-dir"] ?? process.env.HORIZON_DATA_DIR ?? join(homedir(), ".horizon");
  const path = join(dir, "goals-v2.sqlite");
  const { reconcileClaudeCharge } = await import("@horizon/server");
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const receipt = fstatSync(fd);
    for (const stat of [lstatSync(path), receipt]) {
      if (!stat.isFile() || !stat.size || stat.uid !== process.geteuid?.() || stat.mode & 0o022)
        throw new Error("Use operator-owned files without group or public write access.");
    }
    if (receipt.size > 2 * 1024 * 1024) throw new Error("Receipt exceeds 2 MiB.");
    const goal = reconcileClaudeCharge(path, owner, id, key, hash, readFileSync(fd, "utf8"));
    const { state, spentMicroUsd, heldMicroUsd } = goal;
    return JSON.stringify({ id, state, spentMicroUsd, heldMicroUsd });
  } finally {
    closeSync(fd);
  }
}

export async function runGoalCommand(
  command: "create" | "goals" | "goal",
  args: string[],
  fetchImpl = fetch,
): Promise<string> {
  if (command === "goal" && args[1] === "reconcile") return reconcile(args);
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
      options: {
        revision: { type: "string" },
        feedback: { type: "string" },
        "budget-usd": { type: "string" },
      },
    });
    const [id, action] = positionals;
    const revision = Number(values.revision);
    const budget = values["budget-usd"];
    const budgetMicroUsd = budget === undefined ? undefined : parseGoalBudgetUsd(budget);
    if (
      positionals.length !== 2 ||
      !id ||
      id === "." ||
      id === ".." ||
      !goalActions.some((name) => name === action) ||
      !Number.isSafeInteger(revision) ||
      revision < 1 ||
      (action === "steer" && (!values.feedback?.trim() || values.feedback.length > 2000)) ||
      (action !== "steer" && values.feedback !== undefined && action !== "revise") ||
      (budget !== undefined && (action !== "approve" || budgetMicroUsd === undefined))
    )
      throw new Error(goalUsage);
    path += `/${encodeURIComponent(id)}/${action}`;
    body = JSON.stringify({ revision, feedback: values.feedback, budgetMicroUsd });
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
