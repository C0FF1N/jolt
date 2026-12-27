import { mkdir, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import { BrowserMcpError } from "@/errors";
import { env } from "@repo/config/env";
import { enforcePolicy, readPolicy } from "@/policy";

import { GetConsoleLogsTool, ScreenshotTool } from "@repo/types/mcp/tool";

import type { Context } from "@/context";

import { Tool } from "./tool";

export const getConsoleLogs: Tool = {
  schema: {
    name: GetConsoleLogsTool.shape.name.value,
    description: GetConsoleLogsTool.shape.description.value,
    inputSchema: zodToJsonSchema(GetConsoleLogsTool.shape.arguments),
  },
  handle: async (context, _params) => {
    const consoleLogs = await context.sendSocketMessage(
      "browser_get_console_logs",
      {},
    );
    const text: string = consoleLogs
      .map((log) => JSON.stringify(log))
      .join("\n");
    return {
      content: [{ type: "text", text }],
    };
  },
};

const NetworkArgs = z.object({
  filter: z.string().max(200).optional().describe("Only requests whose URL contains this text (case-insensitive), e.g. \"/api/\"."),
  type: z.string().max(30).optional().describe("Resource type: XHR, Fetch, Document, Script, Image, Stylesheet..."),
  failedOnly: z.boolean().optional().describe("Only failed requests and HTTP status >= 400."),
  limit: z.number().int().min(1).max(200).optional().describe("Newest N matches (default 50)."),
  includeHeaders: z.boolean().optional().describe("Also list each response's headers (cookies and credentials are never shown)."),
  urlOf: z.string().max(100).optional().describe("Return the whole URL of this request id (the list cuts long ones), e.g. a video file's address. Token-like values stay masked."),
  responseOf: z.string().max(100).optional().describe("Return the response body of this request id (the #id shown in the list) instead of listing. Capped at 100 KB; sign-in/token requests are refused."),
});

type NetRow = { id?: string; method: string; url: string; type: string; status?: number; failed?: string; ms?: number; headers?: Record<string, string> };

/** Read-only: the page's recent requests (no headers or bodies; token-like query values are masked). */
export const getNetwork: Tool = {
  schema: {
    name: "browser_get_network",
    description:
      "List the connected tab's recent network requests (#id, status, method, type, URL, duration), newest last. Use it to find the API a page calls or why something failed. Only requests made after Jolt connected are listed. includeHeaders adds response headers; responseOf: \"<id>\" returns one response body (JSON a widget fetched, for example) with the page's own cookies and auth.",
    inputSchema: zodToJsonSchema(NetworkArgs),
  },
  handle: async (context, params) => {
    const args = NetworkArgs.parse(params ?? {});
    if (!(await context.requireLink()).has("network")) {
      throw new BrowserMcpError(
        "UNSUPPORTED",
        "The connected extension does not support network inspection.",
        "browser_get_network",
        "Update the Jolt extension, then reconnect.",
      );
    }
    if (args.urlOf !== undefined) {
      await requireCapability(context, "netFullUrl", "browser_get_network", "reading a request's whole URL");
      const r = (await context.sendCustom("browser_get_response", { requestId: args.urlOf, urlOnly: true })) as { url: string };
      return { content: [{ type: "text", text: r.url }] };
    }
    if (args.responseOf !== undefined) {
      await requireCapability(context, "netBodies", "browser_get_network", "reading response bodies");
      const r = (await context.sendCustom("browser_get_response", { requestId: args.responseOf })) as {
        url: string; body?: string; binary?: boolean; bytes?: number; truncated?: boolean;
      };
      const text = r.binary
        ? `${r.url}\n(binary body, about ${r.bytes} bytes; not shown)`
        : `${r.url}\n${r.body ?? ""}${r.truncated ? "\n[body truncated at 100 KB]" : ""}`;
      return { content: [{ type: "text", text }] };
    }
    const { responseOf: _r, urlOf: _u, includeHeaders, ...filters } = args;
    const rows = (await context.sendCustom("browser_get_network", filters)) as NetRow[];
    const line = (r: NetRow) =>
      `${r.id ? `#${r.id} ` : ""}${r.status ?? (r.failed ? "ERR" : "...")} ${r.method} ${r.type} ${r.url}${r.ms !== undefined ? ` ${r.ms}ms` : ""}${r.failed ? ` (${r.failed})` : ""}`;
    const head = (r: NetRow) =>
      includeHeaders && r.headers ? Object.entries(r.headers).map(([k, v]) => `\n    ${k}: ${v}`).join("") : "";
    const text = rows.length ? rows.map((r) => line(r) + head(r)).join("\n") : "No matching requests.";
    return { content: [{ type: "text", text }] };
  },
};

export async function requireCapability(context: Context, cap: string, tool: string, what: string) {
  if (!(await context.requireLink()).has(cap)) {
    throw new BrowserMcpError("UNSUPPORTED", `The connected extension does not support ${what}.`, tool, "Update the Jolt extension, then reconnect.");
  }
}

export const ExtractArgs = z.object({
  kind: z.enum(["tables", "links", "jsonld", "text", "media"]).describe("media: src, type and size of every image, video and audio (a blob: src has no file address; find it with browser_get_network); tables: every <table> as headers+rows; links: text+href (use it to get a link's URL); jsonld: structured data (schema.org) blocks; text: the visible text of every element matching selector (up to 50, 2000 chars each)."),
  selector: z.string().max(200).optional().describe("CSS selector: limits tables/links/jsonld to one part of the page; for text, the elements to read (e.g. \".card .description\")."),
});

/** Shared by browser_extract and the extract step of a batch. */
export async function readExtract(context: Context, params: unknown): Promise<unknown> {
  const args = ExtractArgs.parse(params ?? {});
  await requireCapability(context, "extract", "browser_extract", "extraction");
  if (args.kind === "text") await requireCapability(context, "extractText", "browser_extract", "text extraction");
  if (args.kind === "media") await requireCapability(context, "extractMedia", "browser_extract", "listing media");
  return context.sendCustom("browser_extract", args);
}

/** Read-only: structured data straight from the DOM, far cheaper than reading a snapshot. */
export const extract: Tool = {
  schema: {
    name: "browser_extract",
    description: "Pull structured data from the current page: tables (headers and rows), links, media files, visible text, or JSON-LD. Capped at 200 rows; cell text is trimmed.",
    inputSchema: zodToJsonSchema(ExtractArgs),
  },
  handle: async (context, params) => ({ content: [{ type: "text", text: JSON.stringify(await readExtract(context, params)) }] }),
};

/** Folder PDFs are written to. The model never chooses it, only a file name inside it. */
export function outputDir(): string {
  return path.resolve(env("OUTPUT_DIR") || path.join(os.tmpdir(), "jolt-output"));
}

/** Reduce any requested name to a plain `.pdf` file name (no folders, no dots-only, bounded length). */
export function safePdfName(raw: string | undefined): string {
  const base = (raw ?? "").replace(/\.pdf$/i, "").replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+/, "").slice(0, 80);
  return `${base || `page-${Date.now()}`}.pdf`;
}

const PdfArgs = z.object({ name: z.string().max(100).optional().describe("File name (letters, digits, - _ .). Saved in Jolt's output folder.") });

export const savePdf: Tool = {
  schema: {
    name: "browser_save_pdf",
    description: "Print the current page to a PDF file and return its path. The file is written to Jolt's output folder (JOLT_OUTPUT_DIR, default: system temp/jolt-output).",
    inputSchema: zodToJsonSchema(PdfArgs),
  },
  handle: async (context, params) => {
    const { name } = PdfArgs.parse(params ?? {});
    await requireCapability(context, "pdf", "browser_save_pdf", "PDF export");
    const b64 = (await context.sendCustom("browser_save_pdf", {}, { timeoutMs: 30_000 })) as string;
    const dir = outputDir();
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, safePdfName(name));
    await writeFile(file, Buffer.from(b64, "base64"));
    return { content: [{ type: "text", text: `Saved PDF: ${file}` }] };
  },
};

const DialogArgs = z.object({
  accept: z.boolean().describe("true = OK / Leave / Confirm; false = Cancel / Stay."),
  promptText: z.string().max(2000).optional().describe("Text to enter in a prompt() dialog."),
});
const dialogPolicy = readPolicy();

/** Answer an alert/confirm/prompt/"Leave site?" dialog; until then the page is frozen and other tools fail with DIALOG_OPEN. */
export const dialog: Tool = {
  schema: {
    name: "browser_dialog",
    description:
      "Answer the JavaScript dialog the page has open (alert, confirm, prompt, or \"Leave site?\"). While one is open every other page tool fails with DIALOG_OPEN naming it.",
    inputSchema: zodToJsonSchema(DialogArgs),
  },
  handle: async (context, params) => {
    const a = DialogArgs.parse(params ?? {});
    if (a.accept) enforcePolicy(dialogPolicy, "dialog_accept"); // dismissing is always allowed, even read-only
    await requireCapability(context, "dialog", "browser_dialog", "answering dialogs");
    const d = (await context.sendCustom("browser_dialog", a)) as { type?: string; message?: string };
    context.record?.(`dialog ${a.accept ? "accept" : "dismiss"}`);
    return { content: [{ type: "text", text: `${a.accept ? "Accepted" : "Dismissed"} the ${d?.type ?? ""} dialog${d?.message ? ` "${d.message}"` : ""}.` }] };
  },
};

const TabsArgs = z.object({
  op: z.enum(["list", "open", "switch", "close"]),
  tabId: z.number().int().optional().describe("switch/close: a tab id from list."),
  url: z.string().max(2000).optional().describe("open: an http(s) URL."),
  background: z.boolean().optional().describe("open: leave the current tab as it is, and work in the new one by passing its id as `tab` to other tools."),
});

type TabRow = { id: number; title: string; url: string; current: boolean };
const tabsPolicy = readPolicy();

/**
 * Work across tabs without ever seeing the user's others: only the tab they connected and tabs this
 * session opened. open/switch/close are state-changing, so read-only mode blocks them and
 * JOLT_ALLOWED_HOSTS applies to open.
 */
export const tabs: Tool = {
  schema: {
    name: "browser_tabs",
    description:
      "Manage the tabs Jolt may use: list them, open a new one (it becomes the active tab), switch between them, close ones you opened. Refs and snapshots are per tab: take a new snapshot after open/switch.",
    inputSchema: zodToJsonSchema(TabsArgs),
  },
  handle: async (context, params) => {
    const a = TabsArgs.parse(params ?? {});
    if (a.op === "open") {
      if (!a.url) throw new BrowserMcpError("INVALID_ARGUMENT", "open needs a url.", "browser_tabs");
      enforcePolicy(tabsPolicy, "navigate", a.url);
    } else if (a.op !== "list") {
      enforcePolicy(tabsPolicy, `tabs_${a.op}`);
    }
    await requireCapability(context, "tabs", "browser_tabs", "tab control");
    if (a.background) await requireCapability(context, "parallelTabs", "browser_tabs", "background tabs");
    const out = (await context.sendCustom("browser_tabs", a, { timeoutMs: 30_000 })) as TabRow[] | TabRow | { closed: number };
    if (a.op !== "list" && !a.background) context.lastSnapshot = {}; // a diff against another tab would mislead
    context.record?.(`tabs ${a.op}${a.tabId !== undefined ? ` ${a.tabId}` : ""}`);
    const fmt = (r: TabRow) => `${r.current ? "*" : " "} ${r.id}  ${r.title || "(untitled)"}  ${r.url}`;
    const text = Array.isArray(out) ? (out.length ? out.map(fmt).join("\n") : "No tabs.") : "closed" in out ? `Closed tab ${out.closed}.` : `${a.background ? "Opened in the background" : "Active tab"}:\n${fmt(out)}`;
    return { content: [{ type: "text", text }] };
  },
};

const ViewportArgs = z.object({
  width: z.number().int().min(100).max(8000).optional().describe("Page width in CSS pixels, e.g. 390 for a phone, 768 for a tablet."),
  height: z.number().int().min(100).max(8000).optional().describe("Page height in CSS pixels, e.g. 844."),
  mobile: z.boolean().optional().describe("Behave like a touch device: mobile viewport rules, (hover: none), (pointer: coarse). Default false."),
  deviceScaleFactor: z.number().min(0.5).max(4).optional().describe("Pixel density (default: the screen's own)."),
  reset: z.boolean().optional().describe("true = back to the real window size."),
});
const viewportPolicy = readPolicy();

/** Check responsive layouts without anyone resizing the window. Changes nothing on the site. */
export const viewport: Tool = {
  schema: {
    name: "browser_viewport",
    description:
      "Show the current tab at another screen size to check phone and tablet layouts; screenshots then have that size. Lasts until reset: true, a tab switch or a disconnect. Always reset when done.",
    inputSchema: zodToJsonSchema(ViewportArgs),
  },
  handle: async (context, params) => {
    const a = ViewportArgs.parse(params ?? {});
    if (!a.reset && (a.width === undefined || a.height === undefined)) {
      throw new BrowserMcpError("INVALID_ARGUMENT", "Pass width and height, or reset: true.", "browser_viewport");
    }
    enforcePolicy(viewportPolicy, "viewport");
    await requireCapability(context, "viewport", "browser_viewport", "changing the viewport size");
    const r = (await context.sendCustom("browser_viewport", a)) as { width?: number; height?: number } | undefined;
    context.record?.(a.reset ? "viewport reset" : `viewport ${a.width}x${a.height}`);
    return { content: [{ type: "text", text: `Viewport ${a.reset ? "reset" : "set"}: the page is now ${r?.width} x ${r?.height} CSS pixels.` }] };
  },
};

const DEFAULT_SCREENSHOT_WIDTH = 1280;
const ScreenshotArgs = ScreenshotTool.shape.arguments.extend({
  maxWidth: z
    .number()
    .int()
    .min(0)
    .max(8000)
    .optional()
    .describe(`Largest image width in pixels (default ${DEFAULT_SCREENSHOT_WIDTH}); the page is scaled down to fit. 0 = full resolution.`),
});

export const screenshot: Tool = {
  schema: {
    name: ScreenshotTool.shape.name.value,
    description: ScreenshotTool.shape.description.value,
    inputSchema: zodToJsonSchema(ScreenshotArgs),
  },
  handle: async (context, params) => {
    const { maxWidth } = ScreenshotArgs.parse(params ?? {});
    const width = maxWidth ?? DEFAULT_SCREENSHOT_WIDTH;
    // Older extensions ignore maxWidth and return full resolution, so no capability check is needed.
    const screenshot = await context.sendSocketMessage(
      "browser_screenshot",
      (width > 0 ? { maxWidth: width } : {}) as Record<string, never>,
    );
    return {
      content: [
        {
          type: "image",
          data: screenshot,
          mimeType: "image/png",
        },
      ],
    };
  },
};
