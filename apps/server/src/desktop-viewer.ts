import { randomBytes } from "node:crypto";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";
import { type WebSocket, WebSocketServer, createWebSocketStream } from "ws";
import { readFleetTopology } from "./fleet-topology-store.js";
import { type RouteContext, requireRole, sendJson } from "./routes/context.js";
import { extractRequestToken } from "./sessions.js";

// One grant covers the short handshake and its single resulting viewer.
// The session token stays on the server, never in a URL or the VNC process.
interface Grant {
  origin: string | undefined;
  host: string | undefined;
  token: string | null;
  current: () => boolean;
  connect: () => Promise<Duplex>;
  client?: WebSocket;
}

export function createDesktopViewer(ctx: RouteContext) {
  const sockets = new WebSocketServer({
    noServer: true,
    maxPayload: 1024 * 1024,
    perMessageDeflate: false,
  });
  const grants = new Map<string, Grant>();

  function revalidate(logoutToken?: string) {
    for (const [ticket, grant] of grants) {
      if (grant.token === logoutToken || !grant.current()) {
        grants.delete(ticket);
        grant.client?.terminate();
      }
    }
  }

  function attach(server: Server) {
    server.on("upgrade", (req, socket, head) => {
      const ticket = req.headers["sec-websocket-protocol"];
      const grant = ticket ? grants.get(ticket) : undefined;
      if (
        !ticket ||
        !grant ||
        grant.client ||
        req.url !== "/api/desktop" ||
        req.headers.host !== grant.host ||
        req.headers.origin !== grant.origin ||
        !grant.current()
      ) {
        socket.destroy();
        return;
      }
      sockets.handleUpgrade(req, socket, head, (client) => {
        grant.client = client;
        client.once("close", () => grants.delete(ticket));
        const stream = createWebSocketStream(client);
        stream.on("error", () => client.terminate());
        void grant
          .connect()
          .then((remote) => {
            remote.on("error", () => client.terminate());
            if (client.readyState !== client.OPEN || !grant.current()) {
              remote.destroy();
              client.terminate();
              return;
            }
            client.once("close", () => remote.destroy());
            remote.once("close", () => client.close());
            stream.pipe(remote).pipe(stream);
          })
          .catch(() => client.close(1011, "Desktop unavailable"));
      });
    });
  }

  async function open(req: IncomingMessage, res: ServerResponse, crewId: string, agentId: string) {
    if (!requireRole(ctx, req, res, ["admin"])) return;
    const token = extractRequestToken(req);
    if (req.headers.authorization && !ctx.sessionStore.resolveToken(token))
      return sendJson(res, 401, { error: "unauthorized" });
    const { origin, host } = req.headers;
    const local =
      ["127.0.0.1", "::1", "::ffff:127.0.0.1"].includes(req.socket.remoteAddress ?? "") &&
      /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host ?? "");
    const source = origin && URL.canParse(origin) ? new URL(origin) : null;
    if (
      (!ctx.requireAuth && !local) ||
      (origin !== undefined &&
        (!source ||
          !["http:", "https:"].includes(source.protocol) ||
          source.origin !== origin ||
          (source.host !== host && origin !== res.getHeader("access-control-allow-origin"))))
    ) {
      return sendJson(res, 403, { error: "forbidden" });
    }
    const lookup = () => ctx.getState().crews.find((c) => c.id === crewId);
    const crew = lookup();
    if (!crew) return sendJson(res, 404, { error: "crew_not_found" });
    const dir = ctx.sandboxManager.workspaceDirFor(crew.id);
    const active = (current: typeof crew) =>
      (readFleetTopology(dir) ?? current.fleet?.topology)?.agents.some(
        (a) => a.id === agentId && a.status === "active",
      );
    if (!active(crew)) return sendJson(res, 404, { error: "agent_not_found" });
    if (crew.status === "paused")
      return sendJson(res, 409, {
        error: "crew_paused",
        message: "Resume this crew before opening its desktop.",
      });
    const desktops = ctx.sandboxManager.desktopFor?.(crew);
    const unavailable = () =>
      sendJson(res, 503, {
        error: "desktop_unavailable",
        message: "Start Docker and enable the Horizon desktop image on a local sandbox pool.",
      });
    if (!desktops) return unavailable();
    const current = () => {
      const c = lookup();
      return Boolean(
        c &&
          c.status !== "paused" &&
          ctx.sandboxManager.desktopFor?.(c) === desktops &&
          (!token || ctx.sessionStore.resolveToken(token)?.role === "admin") &&
          active(c),
      );
    };
    try {
      await desktops.ensure(crewId, agentId);
    } catch {
      return unavailable();
    }
    if (!current()) return sendJson(res, 403, { error: "forbidden" });
    const ticket = randomBytes(32).toString("hex");
    grants.set(ticket, {
      origin,
      host,
      token,
      current,
      connect: () => desktops.connect(crewId, agentId),
    });
    setTimeout(() => {
      if (!grants.get(ticket)?.client) grants.delete(ticket);
    }, 30000).unref();
    res.setHeader("cache-control", "no-store");
    sendJson(res, 200, { ticket });
  }

  return {
    attach,
    open,
    revalidate,
    close() {
      grants.clear();
      for (const client of sockets.clients) client.terminate();
      sockets.close();
    },
  };
}
