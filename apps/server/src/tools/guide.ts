import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import { GUIDES } from "@/guides";

import type { Tool, ToolResult } from "./tool";

const GuideArgs = z.object({
  site: z.enum(Object.keys(GUIDES) as [string, ...string[]]).describe("Which site playbook to read."),
});

export const guide: Tool = {
  schema: {
    name: "browser_guide",
    description: `Built-in playbook for a site: layout, where each page is, keyboard shortcuts, and recipes for reading data. Read it once before working on the site. Sites: ${Object.keys(GUIDES).join(", ")}.`,
    inputSchema: zodToJsonSchema(GuideArgs),
  },
  handle: async (_context, params): Promise<ToolResult> => {
    const { site } = GuideArgs.parse(params ?? {});
    return { content: [{ type: "text", text: GUIDES[site].text }] };
  },
};
