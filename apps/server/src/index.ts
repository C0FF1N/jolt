#!/usr/bin/env node
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { program } from "commander";

import { appConfig } from "@repo/config/app.config";

import type { Resource } from "@/resources/resource";
import { createServerWithTools } from "@/server";
import * as batch from "@/tools/batch";
import * as common from "@/tools/common";
import * as custom from "@/tools/custom";
import * as macro from "@/tools/macro";
import * as snapshot from "@/tools/snapshot";
import { env } from "@repo/config/env";
import type { Tool } from "@/tools/tool";

import packageJSON from "../package.json";

function setupExitWatchdog(server: Server) {
  process.stdin.on("close", async () => {
    setTimeout(() => process.exit(0), 15000);
    await server.close();
    process.exit(0);
  });
}

const commonTools: Tool[] = [common.pressKey, common.scroll, common.wait, common.waitFor];

const customTools: Tool[] = [custom.getConsoleLogs, custom.getNetwork, custom.tabs, custom.extract, custom.savePdf, custom.screenshot];

const snapshotTools: Tool[] = [
  common.navigate(true),
  common.goBack(true),
  common.goForward(true),
  snapshot.snapshot,
  snapshot.find,
  snapshot.click,
  snapshot.hover,
  snapshot.type,
  snapshot.selectOption,
  snapshot.uploadFile,
  ...commonTools,
  ...customTools,
  batch.batch,
  macro.macro,
];

/**
 * JOLT_TOOLS=core|forms|diagnostics (comma list) exposes fewer tools so clients that load every
 * schema into context (Cline, Roo) spend less. Unset = everything. Unknown names are ignored.
 */
const PROFILES: Record<string, string[]> = {
  core: ["browser_navigate", "browser_go_back", "browser_go_forward", "browser_snapshot", "browser_find", "browser_click", "browser_type", "browser_press_key", "browser_scroll", "browser_wait_for", "browser_batch"],
  forms: ["browser_tabs", "browser_macro", "browser_select_option", "browser_upload_file", "browser_hover"],
  diagnostics: ["browser_screenshot", "browser_extract", "browser_save_pdf", "browser_get_console_logs", "browser_get_network", "browser_wait"],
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
