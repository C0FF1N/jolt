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
});

type NetRow = { method: string; url: string; type: string; status?: number; failed?: string; ms?: number };

/** Read-only: the page's recent requests (no headers or bodies; token-like query values are masked). */
export const getNetwork: Tool = {
  schema: {
    name: "browser_get_network",
    description:
      "List the connected tab's recent network requests (method, URL, type, status, duration), newest last. Use it to find the API a page calls or why something failed. Only requests made after Jolt connected are listed. Headers and bodies are not included.",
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
    const rows = (await context.sendCustom("browser_get_network", args)) as NetRow[];
    const text = rows.length
      ? rows
          .map((r) => `${r.status ?? (r.failed ? "ERR" : "...")} ${r.method} ${r.type} ${r.url}${r.ms !== undefined ? ` ${r.ms}ms` : ""}${r.failed ? ` (${r.failed})` : ""}`)
          .join("\n")
      : "No matching requests.";
    return { content: [{ type: "text", text }] };
  },
};

async function requireCapability(context: Context, cap: string, tool: string, what: string) {
  if (!(await context.requireLink()).has(cap)) {
    throw new BrowserMcpError("UNSUPPORTED", `The connected extension does not support ${what}.`, tool, "Update the Jolt extension, then reconnect.");
  }
}

const ExtractArgs = z.object({
  kind: z.enum(["tables", "links", "jsonld"]).describe("tables: every <table> as headers+rows; links: text+href; jsonld: structured data (schema.org) blocks."),
  selector: z.string().max(200).optional().describe("CSS selector to limit the search to one part of the page."),
});

/** Read-only: structured data straight from the DOM, far cheaper than reading a snapshot. */
export const extract: Tool = {
  schema: {
    name: "browser_extract",
    description: "Pull structured data from the current page: tables (headers and rows), links, or JSON-LD. Capped at 200 rows; cell text is trimmed.",
    inputSchema: zodToJsonSchema(ExtractArgs),
  },
  handle: async (context, params) => {
    const args = ExtractArgs.parse(params ?? {});
    await requireCapability(context, "extract", "browser_extract", "extraction");
    const data = await context.sendCustom("browser_extract", args);
    return { content: [{ type: "text", text: JSON.stringify(data) }] };
  },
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

const TabsArgs = z.object({
  op: z.enum(["list", "open", "switch", "close"]),
  tabId: z.number().int().optional().describe("switch/close: a tab id from list."),
  url: z.string().max(2000).optional().describe("open: an http(s) URL."),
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
    const out = (await context.sendCustom("browser_tabs", a, { timeoutMs: 30_000 })) as TabRow[] | TabRow | { closed: number };
    if (a.op !== "list") context.lastSnapshot = undefined; // a diff against another tab would mislead
    context.record?.(`tabs ${a.op}${a.tabId !== undefined ? ` ${a.tabId}` : ""}`);
    const fmt = (r: TabRow) => `${r.current ? "*" : " "} ${r.id}  ${r.title || "(untitled)"}  ${r.url}`;
    const text = Array.isArray(out) ? (out.length ? out.map(fmt).join("\n") : "No tabs.") : "closed" in out ? `Closed tab ${out.closed}.` : `Active tab:\n${fmt(out)}`;
    return { content: [{ type: "text", text }] };
  },
};

export const screenshot: Tool = {
  schema: {
    name: ScreenshotTool.shape.name.value,
    description: ScreenshotTool.shape.description.value,
    inputSchema: zodToJsonSchema(ScreenshotTool.shape.arguments),
  },
  handle: async (context, _params) => {
    const screenshot = await context.sendSocketMessage(
      "browser_screenshot",
      {},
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
