// Real-browser check of the v1.1 tools: network log, extract, pdf, tabs, snapshot diff, macros.
// Usage: node src/real-tools.mjs [--headed]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchChrome } from "./chrome.mjs";
import { startFixtureServer } from "./fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const headed = process.argv.includes("--headed");
const port = 19512;
const checks = [];
const check = (name, ok, detail = "") => {
  checks.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${String(detail).slice(0, 400)}`}`);
};
const txt = (r) => (r.content ?? []).map((c) => c.text ?? "").join("\n");

const out = mkdtempSync(path.join(os.tmpdir(), "jolt-real-"));
const fixtures = await startFixtureServer();
const chrome = await launchChrome({ extensionDir: path.join(root, "apps/extension/dist"), headless: !headed });
const client = new Client({ name: "tools", version: "0" });
await client.connect(
  new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "apps/server/dist/index.js")],
    env: { ...process.env, JOLT_PORT: String(port), JOLT_OUTPUT_DIR: out, JOLT_MACRO_DIR: out },
    stderr: "ignore",
  }),
);
const call = (name, a = {}) => client.callTool({ name, arguments: a }, undefined, { timeout: 30000 });

try {
  await new Promise((r) => setTimeout(r, 300));
  await chrome.openPage(`${fixtures.origin}/login`);
  const tabId = await chrome.tabIdFor(fixtures.origin);
  const st = await chrome.connectTab(tabId, port);
  check("connected", st.state === "connected", JSON.stringify(st));

  await call("browser_navigate", { url: `${fixtures.origin}/login`, snapshot: "none" });
  let r = await call("browser_get_network", { type: "Document" });
  check("network log lists the page document", /GET Document .*\/login/.test(txt(r)), txt(r));

  r = await call("browser_extract", { kind: "links" });
  check("extract links returns JSON", !r.isError && Array.isArray(JSON.parse(txt(r))), txt(r));
  r = await call("browser_extract", { kind: "tables", selector: "#nope" });
  check("extract with a bad selector is a clear error", r.isError && /matched nothing/.test(txt(r)), txt(r));

  r = await call("browser_save_pdf", { name: "../evil" });
  const file = txt(r).replace("Saved PDF: ", "").trim();
  check("pdf saved inside the output folder as %PDF", !r.isError && path.dirname(file) === out && readFileSync(file).subarray(0, 4).toString() === "%PDF", txt(r));

  const before = txt(await call("browser_snapshot", { mode: "interactive" }));
  r = await call("browser_snapshot", { mode: "interactive", diff: true });
  check("diff right after a snapshot reports no changes", /\+0 new, -0 gone/.test(txt(r)), txt(r));
  check("first snapshot had content", before.includes("textbox"), before);

  r = await call("browser_tabs", { op: "list" });
  check("tabs list shows only the connected tab", txt(r).split("\n").length === 1 && txt(r).includes("/login"), txt(r));
  r = await call("browser_tabs", { op: "open", url: `${fixtures.origin}/slow` });
  check("open creates and activates a new tab", !r.isError && /Active tab/.test(txt(r)), txt(r));
  r = await call("browser_snapshot", { mode: "interactive" });
  check("the new tab is the one being driven", /Slow page|slow/i.test(txt(r)) || !/Sign in/.test(txt(r)), txt(r));
  r = await call("browser_tabs", { op: "open", url: "javascript:alert(1)" });
  check("non-web URLs are refused", r.isError, txt(r));
  r = await call("browser_tabs", { op: "list" });
  const rows = txt(r).split("\n");
  check("list now shows two tabs", rows.length === 2, txt(r));
  const opened = Number(rows.find((l) => l.startsWith("*"))?.match(/\d+/)?.[0]);
  const home = Number(rows.find((l) => l.startsWith(" "))?.trim().match(/^\d+/)?.[0]);
  r = await call("browser_tabs", { op: "close", tabId: home });
  check("the connected tab cannot be closed by the AI", r.isError, txt(r));
  r = await call("browser_tabs", { op: "close", tabId: opened });
  check("closing the opened tab returns to the home tab", !r.isError, txt(r));
  r = await call("browser_snapshot", { mode: "interactive" });
  check("back on the original page", txt(r).includes("textbox"), txt(r));
  r = await call("browser_tabs", { op: "switch", tabId: 999999 });
  check("switching to a tab it does not own is refused", r.isError, txt(r));

  r = await call("browser_macro", {
    op: "save",
    name: "login-demo",
    steps: [
      { action: "type", find: { role: "textbox", text: "Email" }, text: "{{email}}", submit: false },
      { action: "click", find: { role: "button", text: "Submit" } },
    ],
  });
  check("macro saved", !r.isError && /vars: email/.test(txt(r)), txt(r));
  r = await call("browser_macro", { op: "run", name: "login-demo" });
  check("macro run without vars is refused", r.isError && /Missing vars/.test(txt(r)), txt(r));
  r = await call("browser_macro", { op: "run", name: "login-demo", vars: { email: "macro@example.com" } });
  check("macro runs and finishes", !r.isError && /finished/.test(txt(r)), txt(r));
  r = await call("browser_snapshot");
  check("macro's effect is on the page", txt(r).includes("Welcome macro@example.com"), txt(r));
} catch (e) {
  check("no unexpected exception", false, e?.stack ?? e);
} finally {
  await client.close().catch(() => {});
  await chrome.close();
  await fixtures.close();
  rmSync(out, { recursive: true, force: true });
}
console.log(`\n${checks.filter(Boolean).length}/${checks.length} checks passed`);
process.exit(checks.every(Boolean) ? 0 : 1);
