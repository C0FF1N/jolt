// Real-browser check of the setup and guide page (welcome.html): it opens on install, its copy buttons work, and
// it turns into the guide the first time a tab connects, and only that time.
// Usage: node src/real-welcome.mjs [--shots=<folder>]
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { launchChrome } from "./chrome.mjs";
import { startFixtureServer } from "./fixtures.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const shots = process.argv.find((a) => a.startsWith("--shots="))?.slice(8);
const port = 19531;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${detail}`}`);
};
const until = async (fn, ms = 6000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) if (await fn()) return true;
  return false;
};

const fixtures = await startFixtureServer();
const chrome = await launchChrome({ extensionDir: path.join(root, "apps/extension/dist"), welcome: true });
const client = new Client({ name: "claude-code", version: "0" });
const welcomeUrl = `chrome-extension://${chrome.extensionId}/welcome.html`;
const pages = async () => (await chrome.cdp.send("Target.getTargets")).targetInfos.filter((t) => t.url === welcomeUrl);
const activeUrl = () => chrome.evalIn(chrome.popup, "chrome.tabs.query({active:true}).then(t => t.map(x => x.url).join())");

try {
  check("installing opens the page once", (await until(async () => (await pages()).length > 0)) && (await pages()).length === 1);
  const session = await chrome.attach((await pages())[0].targetId);
  const ev = (js) => chrome.evalIn(session, js);
  const shown = (id) => ev(`getComputedStyle(document.getElementById("${id}")).display !== "none"`);
  // The scan also finds servers that really run on this PC, so the states before the link are forced here.
  const stage = (s) => ev(`document.documentElement.dataset.stage = "${s}"`);
  const shot = async (name, width = 1280) => {
    if (!shots) return;
    await chrome.cdp.send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false }, session);
    await sleep(600);
    const { data } = await chrome.cdp.send("Page.captureScreenshot", { format: "png", captureBeyondViewport: true }, session);
    writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, "base64"));
  };

  await until(() => ev("!!document.documentElement.dataset.os"));
  await stage("setup");
  check("setup shows the install steps, not the guide", (await shown("setup")) && !(await shown("guide")));
  await shot("setup");
  await shot("setup-phone", 390);
  await stage("ready");
  check("with a server running it only asks for a tab", !(await shown("setup")) && (await shown("connect")));
  await shot("ready");

  // Headless Chromium has no usable clipboard permission prompt: record what the page writes.
  await ev("navigator.clipboard.writeText = async (t) => { window.copied = t; }");
  await stage("setup");
  await ev(`document.querySelector("#setup .copyable button").click()`);
  await sleep(50);
  const prompt = await ev("window.copied");
  // The popup asks the background for its status; Chrome delivers that question to this page as well.
  await ev("window.errs = []; addEventListener('unhandledrejection', (e) => errs.push(String(e.reason)))");
  await chrome.evalIn(chrome.popup, "chrome.runtime.sendMessage({ type: 'status' }).then(() => 1)");
  await new Promise((r) => setTimeout(r, 300));
  check("opening the popup does not break the page", (await ev("errs.join()")) === "", await ev("errs.join()"));
  check("the setup prompt is copied whole", /releases\/latest\/download\/jolt-server\.mjs/.test(prompt) && prompt.includes('-- node "<full path>"'), prompt);
  check("the button says so", (await ev(`document.querySelector("#setup .copyable button").textContent`)) === "Copied");
  const texts = await ev(`(async () => { const out = []; for (const b of document.querySelectorAll(".copyable button")) { b.click(); await new Promise(r => setTimeout(r, 5)); out.push(window.copied); } return out; })()`);
  check("every copy button copies its own text", new Set(texts).size === texts.length && texts.every((t) => t.length > 40), JSON.stringify(texts));
  const configs = texts.filter((t) => t.startsWith("{"));
  check("the settings snippets are valid JSON", configs.length === 2 && configs.every((t) => JSON.parse(t)));

  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [path.join(root, "apps/server/dist/index.js")],
    env: { ...process.env, JOLT_PORT: String(port) },
    stderr: "inherit",
  }));
  await chrome.openPage(`${fixtures.origin}/login`);
  const tabId = await chrome.tabIdFor(fixtures.origin);
  await chrome.evalIn(chrome.popup, `chrome.tabs.update(${tabId}, { active: true }).then(() => 1)`);
  const status = await chrome.connectTab(tabId, port);
  check("the tab connects", status.state === "connected", JSON.stringify(status));
  check("the first connection brings the page forward", await until(async () => (await activeUrl()).includes(welcomeUrl)), await activeUrl());
  check("without opening a second one", (await pages()).length === 1);
  check("it shows the guide for this client", await until(async () => (await ev("document.getElementById('title').textContent")) === "Connected to Claude Code"));
  check("and hides the setup steps", (await shown("guide")) && !(await shown("setup")) && !(await shown("connect")));
  await shot("connected");
  await shot("connected-phone", 390);
  check("no sideways scrolling on a phone-sized window", await ev("document.documentElement.scrollWidth <= innerWidth"));

  await chrome.disconnect();
  await chrome.evalIn(chrome.popup, `chrome.tabs.update(${tabId}, { active: true }).then(() => 1)`);
  await chrome.connectTab(tabId, port);
  await sleep(800);
  check("later connections leave the tab in front", !(await activeUrl()).includes(welcomeUrl), await activeUrl());
} finally {
  await client.close().catch(() => undefined);
  await chrome.close();
  await fixtures.close?.();
}
console.log(failed ? `\n${failed} check(s) FAILED` : "\nall checks passed");
process.exit(failed ? 1 : 0);
