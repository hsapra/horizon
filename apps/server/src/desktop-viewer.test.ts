import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { buildStarterFleetTopology } from "@horizon/core";
import { afterEach, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import { crewSlug } from "./daemon-helpers.js";
import { writeFleetTopology } from "./fleet-topology-store.js";
import { createHorizonControlPlane } from "./server.js";

// Exercise the HTTP server, session store and real WebSocket upgrade. The Docker
// integration separately checks the raw VNC stream and lifetime of the home.
vi.mock("./agent-desktop.js", () => ({
  createAgentDesktops: () => ({
    ensure: async () => ({ name: "fixture" }),
    connect: async () => {
      const remote = new PassThrough();
      remote.write("RFB 003.008\n");
      return remote;
    },
    stop: async () => {},
  }),
}));
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});
async function start(requireAuth = true) {
  const dataDir = mkdtempSync(join(tmpdir(), "viewer-auth-"));
  const cp = createHorizonControlPlane({
    dataDir,
    agentDesktopImage: "fixture",
    requireAuth,
    skipCliProbes: true,
  });
  cleanups.push(async () => {
    await cp.close();
    rmSync(dataDir, { force: true, recursive: true });
  });
  const base = await cp.listen(0);
  const crew = "crew/revenue";
  writeFleetTopology(join(dataDir, "crews", crewSlug(crew)), buildStarterFleetTopology());
  const url = `${base}/api/crews/${encodeURIComponent(crew)}`;
  const request = (token?: string, origin = base, agent = "executor") =>
    fetch(`${url}/agents/${agent}/desktop`, {
      method: "POST",
      headers: { origin, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    });
  const issue = async (token?: string) => {
    const resp = await request(token);
    expect(resp.status).toBe(200);
    const json = (await resp.json()) as { ticket: string };
    return json.ticket;
  };
  const connect = (ticket: string, origin = base) =>
    new WebSocket(`${base.replace(/^http/, "ws")}/api/desktop`, ticket, { origin });
  const denied = async (ticket: string, origin = base) => {
    const ws = connect(ticket, origin);
    await expect(once(ws, "open")).rejects.toThrow();
  };
  const view = async (token: string) => {
    const ticket = await issue(token);
    const client = connect(ticket);
    const [msg] = await once(client, "message");
    expect(String(msg)).toBe("RFB 003.008\n");
    return { ticket, client };
  };
  return { cp, base, url, connect, issue, request, view, denied };
}

it("only upgrades a single admin ticket for the issuing origin and an active roster member", async () => {
  const { cp, request, issue, denied, connect } = await start();
  const member = cp.sessionStore.issue({ userId: "m", name: "Member", role: "member", teams: [] });
  expect((await request()).status).toBe(401);
  expect((await request("bad-token")).status).toBe(401);
  expect((await request(member)).status).toBe(403);
  expect((await request(cp.adminToken, "https://outside.invalid")).status).toBe(403);
  expect((await request(cp.adminToken, undefined, "missing")).status).toBe(404);
  const ticket = await issue(cp.adminToken);
  await denied(ticket, "https://outside.invalid");
  const client = connect(ticket);
  await once(client, "message");
  await denied(ticket);
  client.close();
});

it("invalidates pending and open viewers on role loss, logout and crew pause", async () => {
  const { cp, base, url, issue, view, denied, request } = await start();
  const session = cp.sessionStore.issue({ userId: "a", name: "Admin", role: "admin", teams: [] });
  const pending = await issue(session);
  const { client } = await view(session);
  const closed = once(client, "close");
  cp.sessionStore.updateUser("a", { role: "builder" });
  await closed;
  await denied(pending);
  const token = cp.sessionStore.issue({ userId: "b", name: "Admin", role: "admin", teams: [] });
  const loggedOut = once((await view(token)).client, "close");
  await fetch(`${base}/api/auth/logout`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}` },
  });
  await loggedOut;
  const paused = once((await view(cp.adminToken)).client, "close");
  await fetch(`${url}/status`, {
    method: "POST",
    headers: { authorization: `Bearer ${cp.adminToken}`, "content-type": "application/json" },
    body: JSON.stringify({ status: "paused" }),
  });
  await paused;
  expect((await request(cp.adminToken)).status).toBe(409);
});

it("rejects opaque or untrusted browser origins and invalid bearer credentials in local mode", async () => {
  const { request } = await start(false);
  expect((await request(undefined, "null")).status).toBe(403);
  expect((await request(undefined, "https://outside.invalid")).status).toBe(403);
  expect((await request("invalid")).status).toBe(401);
  expect((await request()).status).toBe(200);
});
