import { basename } from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { Context } from "@/context";
import { BrowserMcpError } from "@/errors";
import type { Resource } from "@/resources/resource";
import type { Tool, ToolResult } from "@/tools/tool";
import { now, trace, withTrace } from "@/utils/trace";
import { loadPairingSecret } from "@/pairing";
import { createWebSocketServer } from "@/ws";

const PROTOCOL_VERSION = 2;

type Options = {
  name: string;
  version: string;
  tools: Tool[];
  resources: Resource[];
};

function errorResult(error: unknown): ToolResult {
  const text =
    error instanceof BrowserMcpError ? error.format() : String(error);
  return { content: [{ type: "text", text }], isError: true };
}

function resultBytes(result: ToolResult): number {
  let n = 0;
  for (const c of result.content) {
    n += Buffer.byteLength(c.type === "text" ? c.text : c.data);
  }
  return n;
}

export async function createServerWithTools(options: Options): Promise<Server> {
  const { name, version, tools, resources } = options;
  const context = new Context();
  const server = new Server(
    { name, version },
    {
      capabilities: {
        tools: {},
        resources: {},
      },
    },
  );

  /** Who we are, for the extension popup ("Connected to Claude Code · :9470"); also served at /info. */
  let port = 0;
  /** Project folder this session runs in: the only thing that tells several identical clients apart. */
  const label = basename(process.cwd()).slice(0, 48);
  const startedAt = Date.now();
  const pairingSecret = loadPairingSecret();
  const info = () => ({
    pairing: pairingSecret !== undefined,
    name,
    version,
    protocolVersion: PROTOCOL_VERSION,
    pid: process.pid,
    port,
    startedAt,
    client: server.getClientVersion()?.name ?? null,
    connected: context.hasWs(),
    label,
    wanting: context.wantsTab,
    recent: context.activity,
  });

  const bridge = await createWebSocketServer(undefined, { info });
  const { wss } = bridge;
  port = bridge.port;
  context.identity = `${label} :${port}`;
  console.error(`[${name}] ready for the browser extension on ws://127.0.0.1:${port}`);
  wss.on("error", (error) => {
    console.error(`WebSocket server error: ${error.message}`);
  });

  wss.on("connection", (websocket) => {
    websocket.on("error", () => undefined); // per-socket errors are handled by ExtensionLink
    // A new connection replaces (and rejects pending work on) the old one.
    context.attach(websocket, {
      pairingSecret,
      onHello: () => context.notifyExtension("welcome", info()),
    });
  });
  // The MCP handshake can finish after the extension connected; refresh the client name it shows.
  server.oninitialized = () => context.notifyExtension("welcome", info());

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: tools.map((tool) => tool.schema) };
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => {
    return { resources: resources.map((resource) => resource.schema) };
  });

  server.setRequestHandler(CallToolRequestSchema, (request) =>
    withTrace(async () => {
      const startedAt = now();
      const toolName = request.params.name;
      trace("mcp.received", { tool: toolName });
      const tool = tools.find((tool) => tool.schema.name === toolName);
      if (!tool) {
        return {
          content: [{ type: "text" as const, text: `Tool "${toolName}" not found` }],
          isError: true,
        };
      }

      let result: ToolResult;
      try {
        result = await tool.handle(context, request.params.arguments);
      } catch (error) {
        result = errorResult(error);
      }
      trace("mcp.completed", {
        tool: toolName,
        durationMs: Math.round((now() - startedAt) * 100) / 100,
        bytes: resultBytes(result),
        isError: Boolean(result.isError),
      });
      return result;
    }),
  );

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const resource = resources.find(
      (resource) => resource.schema.uri === request.params.uri,
    );
    if (!resource) {
      return { contents: [] };
    }

    const contents = await resource.read(context, request.params.uri);
    return { contents };
  });

  // Upstream reassigned `server.close` to a function that called `server.close()`
  // (infinite recursion). Capture the original first.
  const closeProtocol = server.close.bind(server);
  server.close = async () => {
    await closeProtocol();
    // Close the extension link first (it terminates the socket); closing the bridge waits for
    // every client socket to end, so doing it first stalls shutdown while a tab is connected.
    await context.close();
    await bridge.close();
  };

  return server;
}
