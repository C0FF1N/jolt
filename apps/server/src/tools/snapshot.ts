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
  const needle = text?.toLowerCase();
  const match = async (mode: "interactive" | "full") => {
    const snap = await captureAriaSnapshot(context, { mode, maxChars: 0 });
    const body = snap.content[0].type === "text" ? snap.content[0].text : "";
    return body
      .split("\n")
      .filter((l) => /\[ref=e\d+\]/.test(l))
      .filter((l) => (!role || new RegExp(`^\\s*- ${role.replace(/[^\w-]/g, "")}\\b`).test(l)) && (!needle || l.toLowerCase().includes(needle)))
      .slice(0, limit)
      .map((l) => l.trim().replace(/:$/, ""));
  };
  // The interactive tree holds controls only; rows, cells, lists and named containers (the rows of a
  // Google Ads grid, for example) exist only in the full tree, so look there before saying "none".
  const seen = { ...context.lastSnapshot }; // the model is not shown these trees: keep diffs against what it saw
  try {
    const hits = await match("interactive");
    return hits.length ? hits : await match("full");
  } finally {
    context.lastSnapshot = seen;
  }
}

const ClickWithOptions = z.object({
  name: ClickTool.shape.name,
  description: ClickTool.shape.description,
  arguments: ClickTool.shape.arguments.extend({
    button: z.enum(["left", "right", "middle"]).optional().describe("right opens context menus (default left)."),
    double: z.boolean().optional().describe("Double-click: enter edit mode, rename, open."),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional().describe("Keys held during the click."),
  }),
});

export const click: Tool = defineActionTool(
  ClickWithOptions,
  (a) => ({ action: "click", element: a.element, ref: a.ref, button: a.button, double: a.double, modifiers: a.modifiers }),
  "status+snapshot",
);

const ClickTextTool = z.object({
  name: z.literal("browser_click_text"),
  description: z.literal(
    "Click a visible element by its text, without a ref. Use it for options of custom dropdowns that the snapshot does not list, and for buttons or links you can see in a screenshot. Snapshot defaults to none.",
  ),
  arguments: z.object({
    text: z.string().min(1).max(500).describe("Visible text of the element to click, e.g. an option in an open dropdown."),
    exact: z.boolean().optional().describe("Match the whole text only (default: whole text first, then contains)."),
    nth: z.number().int().min(0).max(50).optional().describe("Which match to click when several are visible (0 = best)."),
  }),
});

export const clickText: Tool = defineActionTool(
  ClickTextTool,
  (a) => ({ action: "click_text", text: a.text, exact: a.exact, nth: a.nth }),
  "status+snapshot",
  false,
);

const ClickAtTool = z.object({
  name: z.literal("browser_click_at"),
  description: z.literal(
    "Click a point you can see in the most recent browser_screenshot, in that image's pixels. Use it only when neither a ref nor browser_click_text reaches the element (canvas, unusual widgets). Take a fresh screenshot first if the page moved. Snapshot defaults to none.",
  ),
  arguments: z.object({
    x: z.number().min(0).max(20000).describe("Pixels from the left edge of the last screenshot."),
    y: z.number().min(0).max(20000).describe("Pixels from the top edge of the last screenshot."),
    button: z.enum(["left", "right", "middle"]).optional().describe("Default left."),
    double: z.boolean().optional().describe("Double-click."),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional().describe("Keys held during the click."),
    imageWidth: z.number().int().min(1).max(20000).optional().describe("Width of the screenshot as you see it, if it was shown to you smaller than its real size (large maxWidth: 0 images are); x and y are then read at that scale."),
  }),
});

export const clickAt: Tool = defineActionTool(
  ClickAtTool,
  (a) => ({ action: "click_at", x: a.x, y: a.y, button: a.button, double: a.double, modifiers: a.modifiers, imageWidth: a.imageWidth }),
  "status+snapshot",
  false,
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
