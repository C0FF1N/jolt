import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { z } from "zod";

import { BrowserMcpError } from "@/errors";
import type { Context } from "@/context";
import { approvalSummary, enforcePolicy, needsApproval, readPolicy, uploadPathAllowed } from "@/policy";

const element = z.object({
  element: z.string().describe(
    "Human-readable element description used to obtain permission to interact with the element",
  ),
  ref: z.string().describe("Exact target element reference from the page snapshot"),
});

const Modifiers = z.array(z.enum(["Alt", "Control", "Meta", "Shift"])).max(4).optional();

/** ref alone = element centre; ref + x,y = offset from its top-left; x,y alone = viewport CSS pixels. */
const DragPoint = z.object({
  ref: z.string().optional().describe("Element ref from a snapshot (e.g. a canvas)."),
  x: z.number().optional(),
  y: z.number().optional(),
});

/**
 * The single list of primitives shared by individual tools and browser_batch,
 * so a batched action is validated and executed exactly like a standalone one.
 * Deliberately no arbitrary-JavaScript action.
 */
export const ActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("navigate"), url: z.string() }),
  z.object({ action: z.literal("go_back") }),
  z.object({ action: z.literal("go_forward") }),
  element.extend({
    action: z.literal("click"),
    button: z.enum(["left", "right", "middle"]).optional(),
    double: z.boolean().optional(),
    modifiers: Modifiers,
  }),
  element.extend({ action: z.literal("hover") }),
  z.object({
    action: z.literal("drag"),
    points: z.array(DragPoint).min(2).max(200),
    modifiers: Modifiers,
  }),
  element.extend({
    action: z.literal("type"),
    text: z.string(),
    submit: z.boolean().optional(),
  }),
  element.extend({
    action: z.literal("select_option"),
    values: z.array(z.string()),
  }),
  element.extend({
    action: z.literal("upload_file"),
    paths: z.array(z.string()).min(1).max(20),
  }),
  z.object({ action: z.literal("press_key"), key: z.string(), repeat: z.number().int().min(1).max(100).optional() }),
  z.object({
    action: z.literal("click_at"),
    x: z.number().min(0).max(20_000),
    y: z.number().min(0).max(20_000),
    button: z.enum(["left", "right", "middle"]).optional(),
    double: z.boolean().optional(),
    modifiers: Modifiers,
    imageWidth: z.number().int().min(1).max(20_000).optional(),
  }),
  z.object({
    action: z.literal("click_text"),
    text: z.string().min(1).max(500),
    exact: z.boolean().optional(),
    nth: z.number().int().min(0).max(50).optional(),
  }),
  z.object({
    action: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right"]).optional(),
    pixels: z.number().int().min(1).max(20_000).optional(),
    element: z.string().optional(),
    ref: z.string().optional(),
  }),
  z.object({ action: z.literal("wait"), time: z.number().min(0).max(300, "must be at most 300: `time` is in seconds (use `ms` for milliseconds)") }),
  z.object({
    action: z.literal("wait_for"),
    text: z.string().min(1).max(500).optional(),
    textGone: z.string().min(1).max(500).optional(),
    timeoutMs: z.number().int().min(100).max(60_000).optional(),
  }),
]);

export type Action = z.infer<typeof ActionSchema>;

const WAIT_FOR_DEFAULT_MS = 10_000;
/** Added to a click's status when Chrome never confirmed it: "Clicked" alone would be a false success. */
const slowNote = (r: unknown) =>
  (r as { slow?: boolean } | undefined)?.slow
    ? ". WARNING: Chrome was slow to confirm this click (a busy page, or a covered window), so it may not have landed. Check the page before going on"
    : "";
/** Slack added on top of an operation's own duration for transport latency. */
const TRANSPORT_SLACK_MS = 10_000;

const policy = readPolicy();

const STATE_CHANGING = new Set<Action["action"]>([
  "navigate", "go_back", "go_forward", "click", "drag", "type", "select_option", "upload_file", "press_key", "click_text", "click_at",
]);

/** Fails fast (before touching the browser) unless every path is an allowed, existing, absolute file. */
async function checkUploadPaths(paths: string[]): Promise<void> {
  const bad = (message: string, hint: string) =>
    new BrowserMcpError("INVALID_ARGUMENT", message, "upload_file", hint);
  for (const p of paths) {
    if (!isAbsolute(p)) throw bad(`"${p}" is not an absolute path.`, "Use full paths such as C:\\files\\cv.pdf or /home/me/cv.pdf.");
    if (!uploadPathAllowed(p, policy.uploadDirs)) {
      throw new BrowserMcpError(
        "BLOCKED",
        `Uploading "${p}" is blocked: it is outside JOLT_UPLOAD_DIRS.`,
        "upload_file",
        `Allowed folders: ${policy.uploadDirs.join(", ")}.`,
      );
    }
    const info = await stat(p).catch(() => undefined);
    if (!info?.isFile()) throw bad(`"${p}" does not exist or is not a file.`, "Check the path and try again.");
  }
}

const APPROVAL_WAIT_MS = 65_000; // a little over the extension's own 60 s, which answers "denied"

/** JOLT_POLICY=ask: block until the user clicks Approve in the popup. No answer or no support = denied. */
async function requireApproval(context: Context, a: Action): Promise<void> {
  const fail = (message: string, hint: string) => new BrowserMcpError("BLOCKED", message, a.action, hint);
  if (!(await context.requireLink()).has("approval")) {
    throw fail("This action needs the user's approval, but the connected extension cannot ask.", "Update the Jolt extension, or restart the server without JOLT_POLICY=ask.");
  }
  const reply = (await context.sendCustom(
    "browser_approval",
    { summary: approvalSummary(a) },
    { timeoutMs: APPROVAL_WAIT_MS },
  )) as { approved?: boolean };
  if (reply?.approved !== true) {
    throw fail(`The user did not approve: ${approvalSummary(a)}.`, "Do not retry. Ask the user whether they want this done.");
  }
}

/**
 * Executes one primitive and returns a short human-readable status line.
 * A timeout on a state-changing action means the outcome is unknown (the page may still have
 * acted), so the error says so instead of inviting a blind retry of e.g. a submit.
 */
export async function perform(
  context: Context,
  a: Action,
  opts: { deadlineMs?: number } = {},
): Promise<string> {
  enforcePolicy(policy, a.action, a.action === "navigate" ? a.url : undefined);
  if (policy.mode === "ask" && needsApproval(a)) await requireApproval(context, a);
  try {
    const done = await performRaw(context, a, opts);
    context.record?.(done); // optional: test doubles of Context have no activity log
    return done;
  } catch (e) {
    if (e instanceof BrowserMcpError && e.code === "TIMEOUT" && STATE_CHANGING.has(a.action)) {
      throw new BrowserMcpError(
        "TIMEOUT",
        `${e.message} The outcome of this ${a.action} is UNCERTAIN: it may still have taken effect.`,
        e.operation,
        "Take a snapshot and verify the page state before retrying; do not repeat submit/publish/delete-style actions blindly.",
      );
    }
    throw e;
  }
}

async function performRaw(
  context: Context,
  a: Action,
  opts: { deadlineMs?: number } = {},
): Promise<string> {
  const cap = (ms: number) =>
    opts.deadlineMs === undefined ? ms : Math.max(1, Math.min(ms, opts.deadlineMs));
  switch (a.action) {
    case "navigate":
      await context.sendSocketMessage("browser_navigate", { url: a.url }, { timeoutMs: cap(30_000) });
      return `Navigated to ${a.url}`;
    case "go_back":
      await context.sendSocketMessage("browser_go_back", {}, { timeoutMs: cap(30_000) });
      return "Navigated back";
    case "go_forward":
      await context.sendSocketMessage("browser_go_forward", {}, { timeoutMs: cap(30_000) });
      return "Navigated forward";
    case "click": {
      const extra = (a.button !== undefined && a.button !== "left") || a.double === true || (a.modifiers?.length ?? 0) > 0;
      if (!extra) {
        const r = await context.sendSocketMessage("browser_click", { element: a.element, ref: a.ref }, { timeoutMs: cap(30_000) });
        return `Clicked "${a.element}"${slowNote(r)}`;
      }
      if (!(await context.requireLink()).has("pointer")) {
        throw new BrowserMcpError("UNSUPPORTED", "The connected extension cannot right-click, double-click or hold modifiers.", "click", "Update the Jolt extension.");
      }
      const r = await context.sendCustom(
        "browser_click_ex",
        { element: a.element, ref: a.ref, button: a.button, double: a.double, modifiers: a.modifiers },
        { timeoutMs: cap(30_000) },
      );
      const how = [...(a.modifiers ?? []), a.double ? "double" : "", a.button && a.button !== "left" ? a.button : ""].filter(Boolean).join("+");
      return `Clicked "${a.element}" (${how})${slowNote(r)}`;
    }
    case "hover":
      await context.sendSocketMessage("browser_hover", { element: a.element, ref: a.ref }, { timeoutMs: cap(30_000) });
      return `Hovered over "${a.element}"`;
    case "drag":
      if (!(await context.requireLink()).has("drag")) {
        throw new BrowserMcpError("UNSUPPORTED", "The connected extension does not support drag.", "drag", "Update the Jolt extension.");
      }
      await context.sendCustom("browser_drag", { points: a.points, modifiers: a.modifiers }, { timeoutMs: cap(30_000) });
      return `Dragged along ${a.points.length} point(s)`;
    case "type":
      await context.sendSocketMessage(
        "browser_type",
        { element: a.element, ref: a.ref, text: a.text, submit: a.submit ?? false },
        { timeoutMs: cap(30_000) },
      );
      // Never echo the typed text: it may be a secret and would be repeated in the model context.
      return `Typed ${a.text.length} characters into "${a.element}"`;
    case "select_option":
      await context.sendSocketMessage(
        "browser_select_option",
        { element: a.element, ref: a.ref, values: a.values },
        { timeoutMs: cap(30_000) },
      );
      return `Selected option in "${a.element}"`;
    case "upload_file":
      await checkUploadPaths(a.paths);
      if (!(await context.requireLink()).has("upload")) {
        throw new BrowserMcpError(
          "UNSUPPORTED",
          "The connected extension does not support file uploads.",
          "upload_file",
          "Update the Jolt extension.",
        );
      }
      await context.sendCustom(
        "browser_upload_file",
        { element: a.element, ref: a.ref, paths: a.paths },
        { timeoutMs: cap(30_000) },
      );
      return `Uploaded ${a.paths.length} file(s) to "${a.element}"`;
    case "press_key": {
      const times = a.repeat ?? 1;
      for (let i = 0; i < times; i++) {
        await context.sendSocketMessage("browser_press_key", { key: a.key }, { timeoutMs: cap(30_000) });
      }
      return times > 1 ? `Pressed key ${a.key} ${times} times` : `Pressed key ${a.key}`;
    }
    case "click_at": {
      if (!(await context.requireLink()).has("clickAt")) {
        throw new BrowserMcpError("UNSUPPORTED", "The connected Jolt extension cannot click at coordinates.", "click_at", "Reload the Jolt extension (chrome://extensions) and reconnect the tab.");
      }
      if (a.imageWidth !== undefined && !(await context.requireLink()).has("clickAtImageWidth")) {
        throw new BrowserMcpError("UNSUPPORTED", "The connected Jolt extension ignores imageWidth, so the click would miss.", "click_at", "Update the Jolt extension, or use coordinates from a screenshot taken with the default maxWidth.");
      }
      const r = (await context.sendCustom(
        "browser_click_at",
        { x: a.x, y: a.y, button: a.button, double: a.double, modifiers: a.modifiers, imageWidth: a.imageWidth },
        { timeoutMs: cap(30_000) },
      )) as { x?: number; y?: number } | undefined;
      return `Clicked at (${a.x}, ${a.y}) in the last screenshot${r?.x !== undefined ? ` = page (${r.x}, ${r.y})` : ""}${slowNote(r)}`;
    }
    case "click_text": {
      if (!(await context.requireLink()).has("clickText")) {
        throw new BrowserMcpError(
          "UNSUPPORTED",
          "The connected Jolt extension does not support clicking by text.",
          "click_text",
          "Reload the Jolt extension (chrome://extensions) and reconnect the tab.",
        );
      }
      const r = (await context.sendCustom(
        "browser_click_text",
        { text: a.text, exact: a.exact ?? false, nth: a.nth ?? 0 },
        { timeoutMs: cap(30_000) },
      )) as { matches?: number } | undefined;
      const n = r?.matches ?? 1;
      return `Clicked "${a.text}"${n > 1 ? ` (match ${(a.nth ?? 0) + 1} of ${n})` : ""}${slowNote(r)}`;
    }
    case "scroll": {
      if (!a.direction && !a.ref) {
        throw new BrowserMcpError(
          "INVALID_ARGUMENT",
          "scroll needs a `direction` (up/down/left/right) or an element `ref` to scroll into view.",
          "scroll",
        );
      }
      if (!(await context.requireLink()).has("scroll")) {
        throw new BrowserMcpError(
          "UNSUPPORTED",
          "The connected extension does not support scrolling.",
          "scroll",
          "Use browser_press_key with PageDown/PageUp, or update the Jolt extension.",
        );
      }
      const r = (await context.sendCustom(
        "browser_scroll",
        { ref: a.ref, direction: a.direction, pixels: a.pixels },
        { timeoutMs: cap(30_000) },
      )) as { moved?: boolean } | undefined;
      if (r?.moved === false) return `Nothing scrolled ${a.direction}: the page is already at that end, or its content scrolls inside an element (pass its ref)`;
      return a.direction
        ? `Scrolled ${a.direction}${a.element ? ` in "${a.element}"` : ""}`
        : `Scrolled "${a.element ?? a.ref}" into view`;
    }
    case "wait":
      if (!(a.time >= 0 && a.time <= 300)) {
        throw new BrowserMcpError(
          "INVALID_ARGUMENT",
          "wait time must be between 0 and 300 seconds.",
          "wait",
          "Use browser_wait_for to wait for a condition instead of a long sleep.",
        );
      }
      // Upstream used the fixed 30s transport timeout, so waits > 30s always failed.
      await context.sendSocketMessage(
        "browser_wait",
        { time: a.time },
        { timeoutMs: cap(a.time * 1000 + TRANSPORT_SLACK_MS) },
      );
      return `Waited for ${a.time} seconds`;
    case "wait_for": {
      if (!a.text && !a.textGone) {
        throw new BrowserMcpError(
          "INVALID_ARGUMENT",
          "wait_for needs `text` (wait until it appears) or `textGone` (wait until it disappears).",
          "wait_for",
        );
      }
      if (!(await context.requireLink()).has("waitFor")) {
        throw new BrowserMcpError(
          "UNSUPPORTED",
          "The connected extension does not support condition waits.",
          "wait_for",
          "Use browser_wait with a fixed time, or connect with the Jolt extension.",
        );
      }
      const timeoutMs = a.timeoutMs ?? WAIT_FOR_DEFAULT_MS;
      const condition = a.text ? `text "${a.text}" to appear` : `text "${a.textGone}" to disappear`;
      try {
        await context.sendCustom(
          "browser_wait_for",
          { text: a.text, textGone: a.textGone, timeoutMs },
          { timeoutMs: cap(timeoutMs + TRANSPORT_SLACK_MS) },
        );
      } catch (e) {
        if (e instanceof BrowserMcpError && (e.code === "TIMEOUT" || /timed out/i.test(e.message))) {
          throw new BrowserMcpError(
            "TIMEOUT",
            `Timed out after ${timeoutMs}ms waiting for ${condition}.`,
            "wait_for",
            "Take a snapshot to see the current page state, or increase timeoutMs.",
          );
        }
        throw e;
      }
      return `Condition met: ${condition}`;
    }
  }
}
