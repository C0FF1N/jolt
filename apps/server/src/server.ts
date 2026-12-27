import { basename } from "node:path";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { Hub } from "@/hub";
import { ExtensionLink } from "@/transport/link";
import { PROFILE_ARG, TAB_ARG } from "@/tools/profiles";
import { BrowserMcpError } from "@/errors";
import type { Resource } from "@/resources/resource";
import type { Tool, ToolResult } from "@/tools/tool";
import { now, trace, withTrace } from "@/utils/trace";
import { loadPairingSecret } from "@/pairing";
import { createWebSocketServer } from "@/ws";

const PROTOCOL_VERSION = 2;

/** Short code that tells sessions apart in the popup, even two in the same folder (no 0/O, 1/I/L). */
export function sessionCode(rand: () => number = Math.random): string {
  const alphabet = "ACDEFGHJKMNPQRTUVWXY3479";
  return Array.from({ length: 4 }, () => alphabet[Math.floor(rand() * alphabet.length)]).join("");
}
/** An extension that has not said hello by then is an older one: link it as the "default" profile. */
const NO_HELLO_MS = 1_000;

/** These work on the session or the profile, not on one page. */
const NO_TAB = new Set(["browser_tabs", "browser_guide"]);

/** Every tool (except the profile list itself) takes an optional `profile` and `tab`; tools never see them. */
function withProfileArg(schema: Tool["schema"]): Tool["schema"] {
  // "$schema" is the same on every tool and tells the model nothing: leave it out of its context.
  const { $schema: _, ...input } = schema.inputSchema as { $schema?: string; properties?: Record<string, unknown> };
  if (schema.name === "browser_profiles" || typeof input.properties !== "object") return schema;
  return { ...schema, inputSchema: { ...input, properties: { ...input.properties, ...(NO_TAB.has(schema.name) ? {} : { tab: TAB_ARG }), profile: PROFILE_ARG } } as Tool["schema"]["inputSchema"] };
}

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
  const hub = new Hub(version);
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
  const code = sessionCode();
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
    connected: hub.hasWs(),
    /** Several browser profiles may link at once; a newer extension must not treat us as busy. */
    multi: true,
    profiles: hub.profiles.map((c) => ({ id: c.profile.id, name: c.profile.name, connected: c.hasWs() })),
    label,
    code,
    wanting: hub.wantsTab,
    recent: hub.activity,
  });

  const bridge = await createWebSocketServer(undefined, { info });
  const { wss } = bridge;
  port = bridge.port;
  hub.setIdentity(`${label} :${port} · ${code}`);
  console.error(`[${name}] ready for the browser extension on ws://127.0.0.1:${port}`);
  wss.on("error", (error) => {
    console.error(`WebSocket server error: ${error.message}`);
  });

  wss.on("connection", (websocket) => {
    websocket.on("error", () => undefined); // per-socket errors are handled by ExtensionLink
    // Routed by the profile the extension names in hello; the same profile reconnecting replaces
    // its old link (rejecting that link's pending work), other profiles are left alone.
    let bound: ReturnType<Hub["attach"]>;
    const link: ExtensionLink = new ExtensionLink(websocket, {
      pairingSecret,
      onHello: (profile) => {
        // A link keeps the profile it first named; a later hello may only rename it.
        const p = bound ? { id: bound.profile.id, name: profile?.name ?? bound.profile.name } : profile;
        bound = hub.attach(link, p) ?? bound;
        bound?.notifyExtension("welcome", { ...info(), profile: bound.profile });
      },
    });
    hub.addPending(link);
    if (!pairingSecret) {
      setTimeout(() => {
        if (!bound && link.isOpen) bound = hub.attach(link, undefined);
      }, NO_HELLO_MS).unref();
    }
  });
  // The MCP handshake can finish after the extension connected; refresh the client name it shows.
  server.oninitialized = () => hub.notifyAll("welcome", (c) => ({ ...info(), profile: c.profile }));

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return { tools: tools.map((tool) => withProfileArg(tool.schema)) };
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

      const { profile, tab, ...args } = (request.params.arguments ?? {}) as Record<string, unknown>;
      let context = hub.pick(typeof profile === "string" ? profile : undefined);
      let result: ToolResult;
      try {
        if (tab !== undefined && !NO_TAB.has(toolName)) {
          if (!Number.isInteger(tab)) throw new BrowserMcpError("INVALID_ARGUMENT", "`tab` must be a tab id from browser_tabs.", toolName);
          context = context.forTab(tab as number);
        }
        result = await tool.handle(context, args);
      } catch (error) {
        result = errorResult(error);
      }
      const notes = context.takeNotices().map((n) => `Note: ${n}`);
      if (result.isError && context.outdated && result.content.some((c) => c.type === "text" && c.text.includes("UNSUPPORTED"))) {
        notes.push(`Outdated Jolt: ${context.outdated}.`);
      }
      if (notes.length) result = { ...result, content: [...result.content, { type: "text", text: notes.join("\n") }] };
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

    const contents = await resource.read(hub.pick(), request.params.uri);
    return { contents };
  });

  // Upstream reassigned `server.close` to a function that called `server.close()`
  // (infinite recursion). Capture the original first.
  const closeProtocol = server.close.bind(server);
  server.close = async () => {
    await closeProtocol();
    // Close the extension link first (it terminates the socket); closing the bridge waits for
    // every client socket to end, so doing it first stalls shutdown while a tab is connected.
    await hub.close();
    await bridge.close();
  };

  return server;
}
