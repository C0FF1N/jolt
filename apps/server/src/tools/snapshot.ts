import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import {
  ClickTool,
  DragTool,
  HoverTool,
  SelectOptionTool,
  SnapshotTool,
  TypeTool,
  UploadFileTool,
} from "@repo/types/mcp/tool";

import type { Context } from "@/context";
import { captureAriaSnapshot, captureSnapshotDiff } from "@/utils/aria-snapshot";

import { defineActionTool } from "./define";
import type { Tool } from "./tool";

const snapshotArgs = SnapshotTool.shape.arguments.extend({
  mode: z
    .enum(["full", "interactive"])
    .optional()
    .describe(
      "full (default): whole accessibility tree. interactive: only controls, headings and dialogs with refs; much smaller.",
    ),
  maxChars: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Max characters of snapshot to return (0 = unlimited). Default 200000."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Continue a truncated snapshot from this character offset."),
  diff: z
    .boolean()
    .optional()
    .describe("Return only what changed since your previous snapshot (much smaller after small page changes)."),
});

export const snapshot: Tool = {
  schema: {
    name: SnapshotTool.shape.name.value,
    description: SnapshotTool.shape.description.value,
    inputSchema: zodToJsonSchema(snapshotArgs),
  },
  handle: async (context: Context, params) => {
    const { maxChars, offset, mode, diff } = snapshotArgs.parse(params ?? {});
    if (diff) return await captureSnapshotDiff(context, mode);
    return await captureAriaSnapshot(context, { maxChars, offset, mode });
  },
};

const findArgs = z.object({
  role: z.string().optional().describe("ARIA role to match, e.g. button, link, textbox."),
  text: z.string().optional().describe("Case-insensitive text the element's accessible name must contain."),
  limit: z.number().int().min(1).max(100).optional().describe("Max matches (default 20)."),
});

/**
 * Targeted lookup: takes one interactive snapshot server-side and returns only the matching lines
 * (with refs), so the model never reads the whole page to find one control. Refs stay valid for use.
 */
export const find: Tool = {
  schema: {
    name: "browser_find",
    description:
      "Find elements by role and/or name text and return only the matches with refs (much smaller than browser_snapshot).",
    inputSchema: zodToJsonSchema(findArgs),
  },
  handle: async (context: Context, params) => {
    const { role, text, limit } = findArgs.parse(params ?? {});
    if (!role && !text) {
      return { content: [{ type: "text", text: "Pass `role` and/or `text`." }], isError: true };
    }
    const matches = await findLines(context, role, text, limit ?? 20);
    return {
      content: [{ type: "text", text: matches.length ? matches.join("\n") : "No matching elements." }],
    };
  },
};

/** Interactive-snapshot lines (with refs) whose role and/or name match. Shared with macros. */
export async function findLines(context: Context, role: string | undefined, text: string | undefined, limit: number): Promise<string[]> {
  const snap = await captureAriaSnapshot(context, { mode: "interactive", maxChars: 0 });
  const body = snap.content[0].type === "text" ? snap.content[0].text : "";
  const needle = text?.toLowerCase();
  return body
    .split("\n")
    .filter((l) => /\[ref=e\d+\]/.test(l))
    .filter((l) => (!role || new RegExp(`^\\s*- ${role.replace(/[^\w-]/g, "")}\\b`).test(l)) && (!needle || l.toLowerCase().includes(needle)))
    .slice(0, limit)
    .map((l) => l.trim().replace(/:$/, ""));
}

export const click: Tool = defineActionTool(
  ClickTool,
  (a) => ({ action: "click", element: a.element, ref: a.ref }),
  "status+snapshot",
);

export const hover: Tool = defineActionTool(
  HoverTool,
  (a) => ({ action: "hover", element: a.element, ref: a.ref }),
  "status+snapshot",
);

export const type: Tool = defineActionTool(
  TypeTool,
  (a) => ({
    action: "type",
    element: a.element,
    ref: a.ref,
    text: a.text,
    submit: a.submit,
  }),
  "status+snapshot",
);

export const selectOption: Tool = defineActionTool(
  SelectOptionTool,
  (a) => ({
    action: "select_option",
    element: a.element,
    ref: a.ref,
    values: a.values,
  }),
  "status+snapshot",
);

export const uploadFile: Tool = defineActionTool(
  UploadFileTool,
  (a) => ({
    action: "upload_file",
    element: a.element,
    ref: a.ref,
    paths: a.paths,
  }),
  "status+snapshot",
);

/** Not registered upstream either (see index.ts); kept for parity. */
export const drag: Tool = {
  schema: {
    name: DragTool.shape.name.value,
    description: DragTool.shape.description.value,
    inputSchema: zodToJsonSchema(DragTool.shape.arguments),
  },
  handle: async (context: Context, params) => {
    const validatedParams = DragTool.shape.arguments.parse(params);
    await context.sendSocketMessage("browser_drag", validatedParams);
    const snap = await captureAriaSnapshot(context);
    return {
      content: [
        {
          type: "text",
          text: `Dragged "${validatedParams.startElement}" to "${validatedParams.endElement}"`,
        },
        ...snap.content,
      ],
    };
  },
};
