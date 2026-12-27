#!/usr/bin/env node
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { program } from "commander";

import { appConfig } from "@repo/config/app.config";

import type { Resource } from "@/resources/resource";
import { createServerWithTools } from "@/server";
import * as ask from "@/tools/ask-user";
import * as batch from "@/tools/batch";
import * as common from "@/tools/common";
import * as custom from "@/tools/custom";
import * as guide from "@/tools/guide";
import * as macro from "@/tools/macro";
import * as profiles from "@/tools/profiles";
import * as snapshot from "@/tools/snapshot";
import { env } from "@repo/config/env";
import type { Tool } from "@/tools/tool";

import packageJSON from "../package.json";

function setupExitWatchdog(server: Server) {
  let quitting = false;
  const quit = async () => {
    if (quitting) return;
    quitting = true;
    setTimeout(() => process.exit(0), 15000).unref();
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on("close", quit);
  // On Windows stdin does not always close when the MCP client dies, so orphaned servers kept their
  // ports until all of 9470-9480 were taken and new sessions failed to start. Also quit once the
  // process that launched us is gone (signal 0 only checks that the pid exists).
  const parent = process.ppid;
  setInterval(() => {
    try { process.kill(parent, 0); } catch { void quit(); }
  }, 10_000).unref();
}

const commonTools: Tool[] = [common.pressKey, common.drag, common.scroll, common.wait, common.waitFor];

const customTools: Tool[] = [custom.getConsoleLogs, custom.getNetwork, custom.tabs, custom.dialog, custom.extract, custom.savePdf, custom.screenshot, custom.viewport];

const snapshotTools: Tool[] = [
  common.navigate(true),
  common.goBack(true),
  common.goForward(true),
  snapshot.snapshot,
  snapshot.find,
  snapshot.click,
  snapshot.clickText,
  snapshot.clickAt,
  snapshot.hover,
  snapshot.type,
  snapshot.selectOption,
  snapshot.uploadFile,
  ...commonTools,
  ...customTools,
  batch.batch,
  macro.macro,
  ask.askUserTool,
  profiles.profiles,
  guide.guide,
];

/**
 * JOLT_TOOLS=core|forms|diagnostics (comma list) exposes fewer tools so clients that load every
 * schema into context (Cline, Roo) spend less. Unset = everything. Unknown names are ignored.
 */
const PROFILES: Record<string, string[]> = {
  core: ["browser_navigate", "browser_go_back", "browser_go_forward", "browser_snapshot", "browser_find", "browser_click", "browser_click_text", "browser_type", "browser_press_key", "browser_scroll", "browser_wait_for", "browser_dialog", "browser_batch", "browser_ask_user", "browser_profiles", "browser_guide"],
  forms: ["browser_tabs", "browser_macro", "browser_select_option", "browser_upload_file", "browser_hover", "browser_drag", "browser_click_at"],
  diagnostics: ["browser_screenshot", "browser_viewport", "browser_extract", "browser_save_pdf", "browser_get_console_logs", "browser_get_network", "browser_wait"],
};

export function selectTools(all: Tool[], spec = env("TOOLS")): Tool[] {
  const wanted = (spec ?? "").split(",").map((s) => s.trim()).filter((s) => s in PROFILES);
  if (wanted.length === 0) return all;
  const names = new Set(wanted.flatMap((w) => PROFILES[w]));
  if (!names.has("browser_snapshot")) PROFILES.core.forEach((n) => names.add(n));
  return all.filter((t) => names.has(t.schema.name));
}

const resources: Resource[] = [];

async function createServer(): Promise<Server> {
  return createServerWithTools({
    name: appConfig.name,
    version: packageJSON.version,
    tools: selectTools(snapshotTools),
    resources,
  });
}

/**
 * Note: Tools must be defined *before* calling `createServer` because only declarations are hoisted, not the initializations
 */
program
  .version("Version " + packageJSON.version)
  .name(packageJSON.name)
  .action(async () => {
    const server = await createServer();
    setupExitWatchdog(server);

    const transport = new StdioServerTransport();
    await server.connect(transport);
  });
program.parse(process.argv);
