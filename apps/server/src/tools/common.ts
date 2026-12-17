import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import {
  GoBackTool,
  GoForwardTool,
  NavigateTool,
  PressKeyTool,
  WaitTool,
} from "@repo/types/mcp/tool";

import { perform } from "./actions";
import { defineActionTool } from "./define";
import type { Tool, ToolFactory } from "./tool";

export const navigate: ToolFactory = (snapshot) =>
  defineActionTool(
    NavigateTool,
    (a) => ({ action: "navigate", url: a.url }),
    "snapshot-only",
    snapshot,
  );

export const goBack: ToolFactory = (snapshot) =>
  defineActionTool(GoBackTool, () => ({ action: "go_back" }), "snapshot-only", snapshot);

export const goForward: ToolFactory = (snapshot) =>
  defineActionTool(
    GoForwardTool,
    () => ({ action: "go_forward" }),
    "snapshot-only",
    snapshot,
  );

export const wait: Tool = {
  schema: {
    name: WaitTool.shape.name.value,
    description: WaitTool.shape.description.value,
    inputSchema: zodToJsonSchema(WaitTool.shape.arguments),
  },
  handle: async (context, params) => {
    const { time } = WaitTool.shape.arguments.parse(params);
    const status = await perform(context, { action: "wait", time });
    return { content: [{ type: "text", text: status }] };
  },
};

const PressKeyArgs = PressKeyTool.shape.arguments.extend({
  repeat: z.number().int().min(1).max(100).optional().describe("Press the key this many times (default 1), e.g. ArrowDown through a long list."),
});

export const pressKey: Tool = {
  schema: {
    name: PressKeyTool.shape.name.value,
    description: PressKeyTool.shape.description.value,
    inputSchema: zodToJsonSchema(PressKeyArgs),
  },
  handle: async (context, params) => {
    const { key, repeat } = PressKeyArgs.parse(params);
    const status = await perform(context, { action: "press_key", key, repeat });
    return { content: [{ type: "text", text: status }] };
  },
};

const ScrollTool = z.object({
  name: z.literal("browser_scroll"),
  description: z.literal(
    "Scroll the page (or an element, e.g. a feed) up/down/left/right, or scroll an element into view by ref. Returns no snapshot unless snapshot=full.",
  ),
  arguments: z.object({
    direction: z.enum(["up", "down", "left", "right"]).optional().describe("Scroll direction."),
    pixels: z.number().int().min(1).max(20000).optional().describe("Distance in pixels (default ~80% of the viewport)."),
    element: z.string().optional().describe("Human-readable description of the element (when ref is given)."),
    ref: z.string().optional().describe("Element ref from a snapshot: scroll inside it, or into view if no direction."),
  }),
});

export const scroll: Tool = defineActionTool(
  ScrollTool,
  (a) => ({ action: "scroll", direction: a.direction, pixels: a.pixels, element: a.element, ref: a.ref }),
  "status+snapshot",
  false,
);

const WaitForArgs = z.object({
  text: z.string().min(1).max(500).optional().describe("Wait until this text appears on the page."),
  textGone: z.string().min(1).max(500).optional().describe("Wait until this text disappears."),
  timeoutMs: z.number().int().min(100).max(60000).optional().describe("Give up after this long (default 10000)."),
});

export const waitFor: Tool = {
  schema: {
    name: "browser_wait_for",
    description:
      "Wait for text to appear or disappear instead of sleeping a fixed time. Fails with a timeout error naming the condition.",
    inputSchema: zodToJsonSchema(WaitForArgs),
  },
  handle: async (context, params) => {
    const a = WaitForArgs.parse(params ?? {});
    const status = await perform(context, { action: "wait_for", ...a });
    return { content: [{ type: "text", text: status }] };
  },
};

const DragTool = z.object({
  name: z.literal("browser_drag"),
  description: z.literal(
    "Press, move and release the mouse along a path: drag-and-drop, sliders, resizing, or drawing on a canvas with an armed tool. points = [start, ...waypoints, end]; each is {ref} (element centre), {ref,x,y} (offset from the element's top-left, e.g. inside a canvas) or {x,y} (viewport pixels).",
  ),
  arguments: z.object({
    points: z
      .array(z.object({ ref: z.string().optional(), x: z.number().optional(), y: z.number().optional() }))
      .min(2)
      .max(200)
      .describe("Path of points; the button is held down from the first to the last."),
    modifiers: z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional().describe("Keys held during the drag, e.g. [\"Shift\"] to constrain proportions or [\"Alt\"] to duplicate."),
  }),
});

export const drag: Tool = defineActionTool(DragTool, (a) => ({ action: "drag", points: a.points, modifiers: a.modifiers }), "status+snapshot");
