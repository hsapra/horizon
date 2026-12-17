import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { type NativeTool, encodeNativeStep } from "./native-tools.js";

/** One inference, one capability, one pending action. Only the runner can
 * execute it through the normal budget, policy and trace boundaries. */
export async function openClaudeToolBridge(tools: readonly NativeTool[]) {
  const token = randomBytes(32).toString("hex");
  let pending: string | undefined;
  const server = createServer(async (req, res) => {
    if (
      req.headers.host !== address ||
      req.headers.origin !== undefined ||
      req.headers.authorization !== `Bearer ${token}` ||
      req.url !== "/mcp"
    ) {
      res.writeHead(403).end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405, { Allow: "POST" }).end();
      return;
    }
    try {
      let body = "";
      req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 1024 * 1024) {
          res.writeHead(413).end();
          return;
        }
      }
      const { id, method, params } = JSON.parse(body);
      if (id === undefined) {
        res.writeHead(202).end();
        return;
      }
      const reply = (result: unknown) =>
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      switch (method) {
        case "initialize":
          reply({
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "horizon", version: "1.0.0" },
          });
          break;
        case "ping":
          reply({});
          break;
        case "tools/list":
          reply({
            tools: tools.map(({ name, description, inputSchema }) => ({
              name,
              description,
              inputSchema,
            })),
          });
          break;
        case "tools/call":
          try {
            // Each MCP request is independently acknowledged. Refuse extra requests
            // without cancelling an already accepted action (e.g. parallel file reads).
            if (pending) throw new Error("Turn already has a request");
            pending = encodeNativeStep(tools, params.name, params.arguments);
            reply({
              content: [
                { type: "text", text: "Requested. Horizon will return the observation next turn." },
              ],
            });
          } catch {
            reply({
              isError: true,
              content: [{ type: "text", text: "Request exactly one valid tool per turn." }],
            });
          }
          break;
        default:
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: "Method not found" },
            }),
          );
      }
    } catch {
      res.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const bound = server.address();
  if (!bound || typeof bound === "string") throw new Error("Missing Horizon MCP address");
  const address = `127.0.0.1:${bound.port}`;
  const config = {
    mcpServers: {
      horizon: {
        type: "http",
        url: `http://${address}/mcp`,
        headers: { Authorization: "Bearer ${HORIZON_TURN_TOKEN}" },
      },
    },
  };
  return {
    args: [
      "--mcp-config",
      JSON.stringify(config),
      "--allowedTools",
      "mcp__horizon",
      "--max-turns",
      "1",
    ],
    env: { HORIZON_TURN_TOKEN: token, ENABLE_TOOL_SEARCH: "false" },
    action: () => pending,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}
