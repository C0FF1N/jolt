// Real-browser checks for the problems recorded in the field notes (1.2.0): scrolled screenshots, viewport
// emulation, smooth scrolling, sticky bars, long lists, date fields, focus safety, self-closing popups.
// Usage: node src/real-field.mjs [--headed] [--ext=<unpacked extension folder>]
import { createServer } from "node:http";
import { writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { inflateSync } from "node:zlib";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { launchChrome } from "./chrome.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v = "true"]) => [k, v]));
const port = Number(args.port ?? 19533);

const html = `<!doctype html><meta name="viewport" content="width=device-width"><title>Field</title>
<style>html{scroll-behavior:smooth} body{margin:0;font:16px sans-serif} .band{height:1000px} #bar{position:fixed;bottom:0;left:0;right:0;height:90px;background:#222;color:#fff}
#list{height:120px;width:200px;overflow:auto;border:1px solid} #list div{height:30px} #phone{display:none} @media(max-width:500px){#phone{display:block}} </style>
<p id=phone>PHONE LAYOUT</p>
<div class=band style="background:#ff0000"><input id=d type=datetime-local aria-label=When><input id=t aria-label=Name value=old>
<input id=other aria-label=Other><input id=thief aria-label=Thief onfocus="other.focus()">
<div id=ed contenteditable aria-label=Editor role=textbox></div><input type=file aria-label=File>
<div id=list role=listbox>${Array.from({ length: 36 }, (_, i) => `<div role=option onclick="log('opt ${i}')">State ${i}.</div>`).join("")}</div>
<button onclick="window.open('/popup','p','width=300,height=300')">Lookup</button>
<img src="/pic.svg?${"a=1&".repeat(120)}end=1" width=10 height=10 alt=pic></div>
<div class=band style="background:#00ff00"></div><div class=band style="background:#0000ff"><button style="margin-top:930px" onclick="log('low')">Low button</button></div>
<div id=bar>sticky bar</div><pre id=log style="height:300px"></pre>
<script>window.log=(m)=>{document.getElementById('log').textContent+=m+';'; document.title='Field '+document.getElementById('log').textContent};
ed.addEventListener('keydown',e=>log('key '+e.key));
if(location.search==='?swallow') addEventListener('wheel',e=>e.preventDefault(),{passive:false});</script>`;
const popup = `<!doctype html><title>Popup</title><button onclick="opener.log('picked');setTimeout(()=>window.close(),50)">Pick school</button>`;
const web = createServer((q, r) => {
  const svg = q.url.startsWith("/pic");
  r.writeHead(200, { "content-type": svg ? "image/svg+xml" : "text/html; charset=utf-8" });
  r.end(svg ? '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>' : q.url === "/popup" ? popup : html);
});
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${web.address().port}`;

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${String(detail).slice(0, 400)}`}`);
};
const txt = (r) => (r.content ?? []).map((c) => c.text ?? "").join("\n");

/** Width, height and the RGB of one pixel of a non-interlaced 8-bit PNG. */
function pixel(b64, fx, fy) {
  const b = Buffer.from(b64, "base64");
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20), bpp = b[25] === 6 ? 4 : 3;
  const idat = [];
  for (let o = 8; o < b.length; ) {
    const n = b.readUInt32BE(o);
    if (b.toString("latin1", o + 4, o + 8) === "IDAT") idat.push(b.subarray(o + 8, o + 8 + n));
    o += n + 12;
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * bpp;
  let prev = Buffer.alloc(stride);
  const X = Math.floor(w * fx), Y = Math.floor(h * fy);
  for (let y = 0; y <= Y; y++) {
    const f = raw[y * (stride + 1)], line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, u = prev[i], c = i >= bpp ? prev[i - bpp] : 0;
      const p = a + u - c, pa = Math.abs(p - a), pb = Math.abs(p - u), pc = Math.abs(p - c);
      line[i] += f === 1 ? a : f === 2 ? u : f === 3 ? (a + u) >> 1 : f === 4 ? (pa <= pb && pa <= pc ? a : pb <= pc ? u : c) : 0;
    }
    prev = line;
  }
  return { w, h, rgb: [...prev.subarray(X * bpp, X * bpp + 3)].join(",") };
}

const chrome = await launchChrome({ extensionDir: args.ext ?? path.join(root, "apps/extension/dist"), headless: !args.headed, debugPort: port + 100 });
const client = new Client({ name: "field", version: "0" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [path.join(root, "apps/server/dist/index.js")], env: { ...process.env, JOLT_PORT: String(port) }, stderr: "ignore",
}));
const call = (name, a = {}) => client.callTool({ name, arguments: a }, undefined, { timeout: 40000 });
const ref = async (text) => txt(await call("browser_find", { text })).match(/\[ref=(e\d+)\]/)?.[1];
const title = async () => txt(await call("browser_batch", { actions: [{ action: "wait", ms: 50 }] }));
const shot = async (a = {}) => (await call("browser_screenshot", a)).content[0].data;

try {
  await new Promise((r) => setTimeout(r, 300));
  const page = await chrome.attach(await chrome.openPage(`${origin}/`));
  const st = await chrome.connectTab(await chrome.tabIdFor(origin), port);
  check("connected", st.state === "connected", JSON.stringify(st));
  let r = await call("browser_profiles");
  check("profiles shows the extension version", /\[Jolt \d+\.\d+/.test(txt(r)), txt(r));

  // Screenshots
  const tabId = await chrome.tabIdFor(origin);
  for (const [maxWidth, zoom] of [[400, 1], [0, 1], [400, 0.5], [0, 0.5]]) {
    await chrome.evalIn(chrome.popup, `chrome.tabs.setZoom(${tabId}, ${zoom}).then(() => true)`);
    await call("browser_navigate", { url: `${origin}/?m${maxWidth}`, snapshot: "none" });
    let p = pixel(await shot({ maxWidth }), 0.9, 0.2);
    check(`screenshot at the top (maxWidth ${maxWidth}, zoom ${zoom})`, p.rgb === "255,0,0" && (!maxWidth || p.w === 400), JSON.stringify(p));
    await call("browser_scroll", { direction: "down", pixels: 1100 });
    await new Promise((r) => setTimeout(r, 900));
    const y = await chrome.evalIn(page, "scrollY");
    const end = await chrome.evalIn(page, "document.documentElement.scrollHeight - innerHeight");
    check(`scrolled 1100 CSS px (zoom ${zoom})`, Math.abs(y - Math.min(1100, end)) < 3, `${y} of ${end}`);
    await chrome.evalIn(page, "scrollTo({ top: 1100, behavior: 'instant' })");
    p = pixel(await shot({ maxWidth }), 0.9, 0.3);
    check(`screenshot after scrolling 1100 px (maxWidth ${maxWidth}, zoom ${zoom})`, p.rgb === "0,255,0", JSON.stringify(p));
  }

  r = await call("browser_click", { element: "Low button", ref: await ref("Low button"), snapshot: "none" });
  check("click by ref lands at zoom 0.5", (await title()).includes("low;"), txt(r));
  await chrome.evalIn(page, "document.querySelector('button').addEventListener('mousemove', (e) => log('at ' + e.clientX)), scrollTo(0, 0)");
  await chrome.evalIn(chrome.popup, `chrome.tabs.setZoom(${tabId}, 1).then(() => true)`);

  // Scrolling
  await call("browser_navigate", { url: `${origin}/?swallow`, snapshot: "none" });
  r = await call("browser_scroll", { direction: "down", pixels: 1100 });
  check("scrolls a page that swallows the wheel", pixel(await shot(), 0.9, 0.3).rgb === "0,255,0", txt(r));
  r = await call("browser_scroll", { direction: "down", pixels: 9000 });
  r = await call("browser_scroll", { direction: "down", pixels: 500 });
  check("says when nothing scrolled", /Nothing scrolled/.test(txt(r)), txt(r));

  // Clicks
  await call("browser_navigate", { url: `${origin}/`, snapshot: "none" });
  r = await call("browser_click", { element: "Low button", ref: await ref("Low button"), snapshot: "none" });
  check("click by ref right after navigating, target under a sticky bar", !r.isError && (await title()).includes("low;"), txt(r));
  await call("browser_navigate", { url: `${origin}/`, snapshot: "none" });
  r = await call("browser_click_text", { text: "State 30." });
  check("click_text on an option scrolled out of its list", (await title()).includes("opt 30;"), txt(r) + (await title()));

  // Typing
  r = await call("browser_type", { element: "When", ref: await ref("When"), text: "2027-01-02T13:30", submit: false, snapshot: "none" });
  r = await call("browser_snapshot");
  check("datetime-local is filled", /2027|13:30|01:30|\b30\b/.test(txt(r).split("\n").filter((l) => /When|Minutes|Year|spinbutton/i.test(l)).join("\n")), txt(r).slice(0, 900));
  r = await call("browser_type", { element: "When", ref: await ref("When"), text: "2 Jan", submit: false, snapshot: "none" });
  check("a bad date is refused with the format", r.isError && /YYYY-MM-DDTHH:MM/.test(txt(r)), txt(r));
  r = await call("browser_type", { element: "Editor", ref: await ref("Editor"), text: "", submit: false, snapshot: "none" });
  check("empty text into an empty editor only focuses it", !r.isError && !(await title()).includes("key Delete"), await title());
  r = await call("browser_type", { element: "Name", ref: await ref("Name"), text: "", submit: false });
  check("empty text still clears a field", !r.isError && !/"Name"[^\n]*old/.test(txt(r)), txt(r));
  r = await call("browser_type", { element: "Thief", ref: await ref("Thief"), text: "secret", submit: false, snapshot: "none" });
  check("refuses to type when another field takes the focus", r.isError && /Nothing was typed/.test(txt(r)), txt(r));

  // Upload without file access
  const file = path.join(os.tmpdir(), "jolt-field.txt");
  writeFileSync(file, "x");
  r = await call("browser_upload_file", { element: "File", ref: await ref("File"), paths: [file], snapshot: "none" });
  check("upload works or names the Chrome setting to turn on", !r.isError || /Allow access to file URLs/.test(txt(r)), txt(r));
  console.log(`      ${txt(r).slice(0, 120)}`);

  // Network and media
  await call("browser_navigate", { url: `${origin}/`, snapshot: "none" });
  r = await call("browser_get_network", { filter: "pic.svg" });
  const id = txt(r).match(/^#(\S+)/)?.[1];
  check("long URLs are cut in the list", txt(r).includes("…"), txt(r));
  check("urlOf returns the whole URL", txt(await call("browser_get_network", { urlOf: id })).endsWith("end=1"));
  r = await call("browser_extract", { kind: "media" });
  check("extract media lists the image", !r.isError && JSON.parse(txt(r))[0]?.src.endsWith("end=1"), txt(r));

  // Viewport
  r = await call("browser_viewport", { width: 390, height: 844, mobile: true, deviceScaleFactor: 2 });
  let p = pixel(await shot({ maxWidth: 0 }), 0.9, 0.5);
  check("viewport 390x844@2 screenshot size", p.w === 780 && p.h === 1688, JSON.stringify(p) + txt(r));
  check("phone media query applies", txt(await call("browser_extract", { kind: "text", selector: "#phone" })).includes("PHONE"));
  r = await call("browser_viewport", { reset: true });
  check("viewport reset", !r.isError && !/ 390 x/.test(txt(r)), txt(r));

  // click_at scales
  r = await call("browser_click_text", { text: "State 1." });
  await shot({ maxWidth: 0 });
  r = await call("browser_click_at", { x: 100, y: 50, imageWidth: 400 });
  check("click_at with imageWidth maps to the page", /page \(\d+, \d+\)/.test(txt(r)), txt(r));
  console.log(`      ${txt(r)}`);

  // Batch: find after a navigate, ms alias
  r = await call("browser_batch", { actions: [{ action: "navigate", url: `${origin}/?b` }, { action: "wait", ms: 20 }, { action: "click", find: { role: "button", text: "Low" } }] });
  check("batch: find works after a navigate", JSON.parse(r.content[0].text).ok, txt(r));
  r = await call("browser_batch", { actions: [{ action: "wait", time: 2500 }] });
  check("batch: wait says its unit", /in seconds/.test(txt(r)), txt(r));

  // A popup that closes itself
  await call("browser_click_text", { text: "Lookup" });
  await new Promise((r) => setTimeout(r, 800));
  r = await call("browser_tabs", { op: "list" });
  const pop = txt(r).match(/(\d+)\s+Popup/)?.[1];
  check("popup is adopted", !!pop, txt(r));
  await call("browser_tabs", { op: "switch", tabId: Number(pop) });
  r = await call("browser_click_text", { text: "Pick school" });
  console.log(`      ${txt(r)}`);
  await new Promise((r) => setTimeout(r, 1000));
  r = await call("browser_snapshot", { mode: "interactive" });
  check("back on the opener after the popup closed, and says so", !r.isError && /Page Title: Field/.test(txt(r)) && /picked/.test(txt(r)), txt(r));
  console.log(`      ${txt(r).match(/Note: .*/)?.[0]}`);
} catch (e) {
  check("no unexpected exception", false, e?.stack ?? e);
} finally {
  await client.close().catch(() => {});
  await chrome.close();
  web.close();
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
