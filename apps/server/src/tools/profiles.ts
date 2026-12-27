import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type { Context } from "@/context";

import type { Tool, ToolResult } from "./tool";

const PAGE_READ_MS = 3_000;

/** `profile` argument added to every other tool's schema by the server (see server.ts). */
export const PROFILE_ARG = {
  type: "string",
  description:
    "Chrome profile to act in (name or id from browser_profiles); needed only when several are connected.",
} as const;

/** `tab` argument, added the same way to every tool that works on a page. */
export const TAB_ARG = {
  type: "integer",
  description: "Act in this tab (id from browser_tabs) without switching to it. Calls in different tabs run in parallel.",
} as const;

export const profiles: Tool = {
  schema: {
    name: "browser_profiles",
    description:
      "Show this session's entry in the Jolt popup (label, port and code, so the user picks the right one when several sessions run) and list the Chrome profiles linked to this session (each profile runs its own Jolt extension) with the page each one is on. Pass a profile's name as `profile` on any other tool to act in it; work in different profiles can run at the same time.",
    inputSchema: zodToJsonSchema(z.object({})),
  },
  handle: async (context: Context): Promise<ToolResult> => {
    const list = context.hub?.profiles ?? [];
    const me = context.hub?.identity ? `This session's entry in the Jolt popup: "${context.hub.identity}".\n` : "";
    if (list.length === 0) {
      return {
        content: [
          {
            type: "text",
            text: `${me}No browser profile is linked yet. In each Chrome profile: open the Jolt popup on the tab to use, set its Profile name, pick this session's entry and press Connect.`,
          },
        ],
      };
    }
    const rows = await Promise.all(
      list.map(async (c) => {
        const who = `"${c.profile.name}" (id ${c.profile.id})`;
        if (!c.hasWs()) return `- ${who}: disconnected`;
        const read = (type: "getUrl" | "getTitle") =>
          c.sendSocketMessage(type, undefined, { timeoutMs: PAGE_READ_MS }).catch(() => "?");
        const [url, title] = await Promise.all([read("getUrl"), read("getTitle")]);
        const ver = c.outdated ? ` [OUTDATED: ${c.outdated}]` : ` [Jolt ${c.extensionVersion}]`;
        return `- ${who}: ${title} — ${url}${ver}`;
      }),
    );
    return { content: [{ type: "text", text: `${me}${rows.join("\n")}` }] };
  },
};
