// Real-browser checks for 1.4.0: disabled targets, waiting finds, loops and conditions, parallel tabs,
// handing the page to the user, and recording a macro.
// Usage: node src/real-flow.mjs [--headed] [--ext=<unpacked extension folder>] [--port=19553]
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { launchChrome } from "./chrome.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const args = Object.fromEntries(process.argv.slice(2).map((a) => a.replace(/^--/, "").split("=")).map(([k, v = "true"]) => [k, v]));
const port = Number(args.port ?? 19553);

const page = (title, body) => `<!doctype html><meta charset=utf-8><title>${title}</title><style>body{font:16px sans-serif}button,input,select{height:30px}</style>${body}`;
const routes = {
  "/": page("Start", `<button id=pay disabled onclick="hits.textContent+='pay;'">Pay</button>
    <button id=never disabled>Never</button><fieldset disabled><input aria-label=Locked></fieldset>
    <pre id=hits></pre><div id=late></div><button onclick="this.textContent='clicked '+(++n)">Count</button>
    <script>n=0; const q=new URLSearchParams(location.search);
    if(q.has('enable')) setTimeout(()=>pay.disabled=false,900);
    if(q.has('late')) setTimeout(()=>{late.innerHTML='<button onclick="hits.textContent+=\\'late;\\'">Late button</button>'},900)</script>`),
  "/list": page("List", `<table id=t><thead><tr><th>Item</th></tr></thead><tbody></tbody></table><button id=next>Next</button><button>Next steps</button>
    <script>let p=0; const draw=()=>{p++; t.tBodies[0].innerHTML='<tr><td>row '+p+'a</td></tr><tr><td>row '+p+'b</td></tr>'; next.disabled=p===4}; next.onclick=draw; draw()</script>`),
  "/form": page("Form", `<form action=/done><label>Email <input name=e type=email></label><label>Password <input name=p type=password></label>
    <label><input type=checkbox name=c> Remember me</label><label>Plan <select name=s><option>Free<option>Pro</select></label>
    <button type=button>Delete</button><button type=button id=d2 onclick="document.title='second delete'">Delete</button><button>Sign in <span aria-hidden=true>→</span></button></form>`),
  "/done": page("Done page", "<h1>Welcome</h1><script>document.title='Done '+location.search</script>"),
};
// Like Wikipedia: "Search" is a plain link until scripts, fetched one after another once the page is up, take it over.
routes["/hydrate"] = page("Hydrate", `<a id=s href="/done?wrong">Search</a><script>const add=(n)=>{const e=document.createElement('script');e.src='/late.js?'+n;document.head.append(e)};addEventListener('load',()=>setTimeout(add,20,1))</script>`);
// Found while recording on real sites: a field used twice, a suggestion that takes the typed text away, web components.
routes["/record"] = page("Record", `<input id=add aria-label="New item" onkeydown="if(event.key==='Enter'){log.textContent+=value+';';value=''}">
  <input id=q aria-label=Find onfocus="this.setAttribute('role','combobox')" oninput="sug.hidden=!value"><button id=sug hidden onmousedown="event.preventDefault()" onclick="log.textContent+='picked '+q.value+';';q.value=''">Suggestion</button>
  <x-b>Open</x-b> <x-b id=second>Open</x-b><div id=bar style="width:300px;height:60px;cursor:pointer"><div style="width:90px"><span>Loaded: 18.9%</span></div></div><pre id=log></pre>
  <script>customElements.define('x-b',class extends HTMLElement{constructor(){super();this.attachShadow({mode:'open'}).innerHTML='<button><slot></slot></button>';this.onclick=()=>log.textContent+=(this.id||'first')+';'}})</script>`);
const web = createServer((q, r) => {
  if (q.url.startsWith("/late.js")) {
    const js = q.url.endsWith("1") ? "setTimeout(add,20,2)" : "s.onclick=(e)=>{e.preventDefault();document.title='search opened'}";
    return setTimeout(() => { r.writeHead(200, { "content-type": "text/javascript" }); r.end(js); }, 500);
  }
  // A navigation that takes a moment, so a wait is still running when the page changes.
  if (q.url.startsWith("/done?slow")) return setTimeout(() => { r.writeHead(200, { "content-type": "text/html" }); r.end(routes["/done"]); }, 700);
  r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  r.end(routes[q.url.split("?")[0]] ?? "");
});
await new Promise((r) => web.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${web.address().port}`;

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : `  -> ${String(detail).slice(0, 600)}`}`);
};
const txt = (r) => (r.content ?? []).map((c) => c.text ?? "").join("\n");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const macros = mkdtempSync(path.join(os.tmpdir(), "jolt-flow-"));
const chrome = await launchChrome({ extensionDir: args.ext ?? path.join(root, "apps/extension/dist"), headless: !args.headed, debugPort: port + 100 });
const client = new Client({ name: "flow", version: "0" });
await client.connect(new StdioClientTransport({
  command: process.execPath, args: [path.join(root, "apps/server/dist/index.js")], env: { ...process.env, JOLT_PORT: String(port), JOLT_MACRO_DIR: macros }, stderr: "ignore",
}));
const call = (name, a = {}) => client.callTool({ name, arguments: a }, undefined, { timeout: 60000 });
const batch = async (actions, extra = {}) => JSON.parse((await call("browser_batch", { actions, finalSnapshot: "none", ...extra })).content[0].text);
const ref = async (text, more = {}) => txt(await call("browser_find", { text, ...more })).match(/\[ref=(e\d+)\]/)?.[1];
const go = (p, more = {}) => call("browser_navigate", { url: origin + p, snapshot: "none", ...more });

try {
  await sleep(300);
  const user = await chrome.attach(await chrome.openPage(`${origin}/`));
  const js = (e) => chrome.evalIn(user, e);
  const st = await chrome.connectTab(await chrome.tabIdFor(origin), port);
  check("connected", st.state === "connected", JSON.stringify(st));

  // A page whose own script is not there yet
  await go("/hydrate");
  await call("browser_click_text", { text: "Search" });
  check("a click waits for the scripts of a page that just opened", (await js("document.title")) === "search opened", await js("location.href"));

  // Disabled targets
  await go("/?enable");
  let r = await call("browser_click", { element: "Pay", ref: await ref("Pay"), snapshot: "none" });
  check("click waits until the button is enabled", !r.isError && (await js("hits.textContent")) === "pay;", txt(r));
  await go("/?enable");
  r = await call("browser_click_text", { text: "Pay" });
  check("click_text waits until the button is enabled", !r.isError && (await js("hits.textContent")) === "pay;", txt(r));
  const [a, b, c] = [await ref("Never"), await ref("Never"), await ref("Locked")];
  r = await call("browser_click", { element: "Never", ref: a, snapshot: "none" });
  check("a button that stays disabled is an error, not 'Clicked'", r.isError && /disabled/.test(txt(r)), txt(r));
  check("refs are stable", a === b);
  r = await call("browser_type", { element: "Locked", ref: c, text: "x", submit: false, snapshot: "none" });
  check("typing into a disabled field is an error", r.isError && /disabled/.test(txt(r)), txt(r));

  // Waiting finds, loops, conditions
  await go("/?late");
  let o = await batch([{ action: "click", find: { role: "button", text: "Late button" } }]);
  check("a batch step waits for its element", o.ok && (await js("hits.textContent")) === "late;", JSON.stringify(o));
  o = await batch([{ action: "repeat", times: 3, steps: [{ action: "click", find: { role: "button", text: "Count" } }, { action: "wait", ms: 10 }] }]).catch((e) => ({ e }));
  check("repeat stops at the first failure and says where", o.ok === false && /round 2, step 1 \(click\)/.test(o.results[0].error.message), JSON.stringify(o));
  await go("/list");
  o = await batch([{ action: "repeat", while: { find: { role: "button", text: "Next" } }, steps: [{ action: "extract", kind: "tables" }, { action: "click", find: { role: "button", text: "Next" } }] }, { action: "extract", kind: "tables" }]);
  const pages = [...(o.results[0].data ?? []), o.results[1]?.data];
  check("reads every page of a list in one call", o.ok && ["1a", "2b", "3a", "4b"].every((k) => JSON.stringify(pages).split(`row ${k}`).length === 2), JSON.stringify(o));
  o = await batch([
    { action: "if", find: { role: "button", text: "Accept cookies" }, then: [{ action: "click", find: { text: "Accept cookies" } }] },
    { action: "if", text: "row 4a", then: [{ action: "navigate", url: `${origin}/form` }], else: [{ action: "navigate", url: `${origin}/` }] },
    { action: "repeat", items: ["a@x.io", "b@x.io"], steps: [{ action: "type", find: { role: "textbox", text: "Email" }, text: "{{item}}" }] },
    { action: "click", find: { role: "button", text: "Delete", nth: 1 } },
  ]);
  check("conditions, items and nth", o.ok && (await js("document.title + document.querySelector('[name=e]').value")) === "second deleteb@x.io", JSON.stringify(o));
  r = await call("browser_batch", { actions: [{ action: "press_key", key: "a" }, { action: "repeat", times: 2, steps: [{ action: "nope" }] }] });
  check("a bad nested step stops the batch before anything runs", r.isError && /actions\[1\]\.steps\[0\].*no actions were executed/s.test(txt(r)), txt(r));

  await js(`(() => { const a = document.createElement('a'); a.href = '/done?slow'; a.textContent = 'Go slow'; document.body.append(a); })()`);
  o = await batch([{ action: "click", find: { role: "link", text: "Go slow" } }, { action: "wait_for", text: "Welcome", timeoutMs: 5000 }]);
  check("wait_for goes on across a navigation", o.ok, JSON.stringify(o));
  await go("/form");

  // Parallel tabs
  const home = await js("document.title");
  const open = async (p) => Number(txt(await call("browser_tabs", { op: "open", url: origin + p, background: true })).match(/^\s+(\d+)/m)?.[1]);
  const tabs = await Promise.all([open("/?a"), open("/?b"), open("/?c")]);
  check("background tabs open without taking over", tabs.every(Number.isInteger) && /\* .*Form/.test(txt(await call("browser_tabs", { op: "list" }))), tabs);
  const t0 = Date.now();
  const rounds = await Promise.all(tabs.map(async (tab, i) => {
    let label = "Count";
    for (let k = 1; k <= 5; k++) {
      const found = txt(await call("browser_find", { tab, role: "button", text: label })).match(/\[ref=(e\d+)\]/)?.[1];
      const res = await call("browser_click", { tab, element: label, ref: found, snapshot: "none" });
      if (res.isError) return txt(res);
      label = `clicked ${k}`;
    }
    const seen = txt(await call("browser_snapshot", { tab }));
    return seen.includes("clicked 5") && seen.includes(`?${"abc"[i]}`) ? "ok" : seen;
  }));
  const took = Date.now() - t0;
  check("three tabs worked at the same time, each in its own page", rounds.every((x) => x === "ok"), JSON.stringify(rounds));
  check(`15 clicks across 3 background tabs were not stalled (${took} ms)`, took < 4_000, took);
  const slow = Date.now();
  await Promise.all(tabs.map((tab) => call("browser_wait", { tab, time: 1 })));
  check("calls in different tabs run in parallel", Date.now() - slow < 2_000, Date.now() - slow);
  check("the current tab was left alone", (await js("document.title")) === home);
  r = await call("browser_snapshot", { tab: 999999 });
  check("a tab Jolt does not own is refused", r.isError && /not one Jolt may use/.test(txt(r)), txt(r));
  await call("browser_tabs", { op: "switch", tabId: tabs[0] });
  const shotAt = Date.now();
  r = await call("browser_screenshot", { tab: tabs[1] });
  const shotMs = Date.now() - shotAt;
  check("a screenshot of a background tab works", !r.isError && r.content[0].data?.length > 1000, txt(r));
  const front = await chrome.evalIn(chrome.popup, "chrome.tabs.query({ active: true }).then((t) => t.map((x) => x.id))");
  check(`and is quick (${shotMs} ms)`, shotMs < 3_000, shotMs);
  check("and leaves the tab in front alone", front.includes(tabs[0]) && !front.includes(tabs[1]), front);
  const homeId = await chrome.tabIdFor(`${origin}/form`);
  await call("browser_tabs", { op: "switch", tabId: homeId });
  for (const tab of tabs) await call("browser_tabs", { op: "close", tabId: tab });

  // The user's own (trusted) input, from outside Jolt
  const press = async (x, y) => {
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) {
      await chrome.cdp.send("Input.dispatchMouseEvent", { type, x, y, button: type === "mouseMoved" ? "none" : "left", clickCount: 1 }, user);
    }
  };
  const rect = async (sel) => JSON.parse(await js(`(() => { const r = (${sel}).getBoundingClientRect(); return JSON.stringify([r.left, r.top, r.right, r.bottom]); })()`));
  const press_ = async (sel) => { const q = await rect(sel); await press((q[0] + q[2]) / 2, (q[1] + q[3]) / 2); };
  const keys = (text) => chrome.cdp.send("Input.insertText", { text }, user);
  const cardUp = async () => { for (let i = 0; i < 40; i++) { if (await js("!!document.querySelector('jolt-card')").catch(() => false)) return true; await sleep(100); } return false; };
  const done = async () => { const q = await rect("document.querySelector('jolt-card')"); await press(q[0] + 45, q[3] - 30); };

  await go("/form");
  let turn = call("browser_ask_user", { message: "Sign in, please" });
  check("the card shows", await cardUp());
  r = await call("browser_click", { element: "Delete", ref: await ref("Delete"), snapshot: "none" });
  check("the AI cannot act while it is the user's turn", r.isError && /user is doing a step/.test(txt(r)), txt(r));
  await js("(() => { const c = document.querySelector('jolt-card'); c.click(); c.dispatchEvent(new Event('done')); })()");
  check("page scripts see no binding", (await js("typeof globalThis.__joltHandoff")) === "undefined");
  await js("location.href='/done?by=user'");
  await sleep(500);
  check("the card comes back after a navigation", await cardUp());
  await done();
  r = await turn;
  check("Done hands the page back", !r.isError && /pressed Done.*\/done\?by=user/s.test(txt(r)), txt(r));
  await sleep(200);
  check("the card is gone", !(await js("!!document.querySelector('jolt-card')")));
  r = await call("browser_ask_user", { message: "Wait", waitSeconds: 1 });
  check("a long step can be waited for in several calls", !r.isError && /has not finished yet/.test(txt(r)), txt(r));
  check("the popup shows it too", (await chrome.evalIn(chrome.popup, "document.getElementById('approval-h').textContent + document.getElementById('approve').textContent")) === "Your turnDone");
  await chrome.evalIn(chrome.popup, "document.getElementById('approve').click()");
  r = await call("browser_ask_user", { message: "Wait", waitSeconds: 2 });
  check("Done in the popup counts", !r.isError && /pressed Done/.test(txt(r)), txt(r));

  // Recording
  await go("/form");
  turn = call("browser_macro", { op: "record", name: "login" });
  await cardUp();
  await press_("document.querySelector('[name=e]')"); await keys("me@x.io");
  await press_("document.querySelector('[name=p]')"); await keys("hunter2");
  await press_("document.querySelector('[name=c]').parentElement.firstChild.nextSibling ? document.querySelector('[name=c]') : document.body");
  await press_("document.querySelector('#d2')");
  await press_("[...document.querySelectorAll('button')].pop()");
  await sleep(700); await cardUp(); await done();
  r = await turn;
  const file = readFileSync(path.join(macros, "macros.json"), "utf8");
  check("the recording is saved", !r.isError && /Saved "login"/.test(txt(r)), txt(r));
  check("the password was never saved or shown", !/hunter2/.test(file + txt(r)) && /\{\{password\}\}/.test(file), file);
  check("typed text is not repeated to the AI", !txt(r).includes("me@x.io"), txt(r));
  check("no step is recorded twice", JSON.parse(file).login.length === 6, file);
  check("the second of two equal buttons is told apart", /"nth": 1/.test(file), file);
  await go("/");
  r = await call("browser_macro", { op: "run", name: "login", vars: { password: "s3cret" } });
  await sleep(300);
  const title = decodeURIComponent(await js("document.title"));
  check("the recording replays", !r.isError && title.includes("e=me@x.io") && title.includes("p=s3cret") && title.includes("c=on"), txt(r) + title);

  await go("/record");
  turn = call("browser_macro", { op: "record", name: "parts" });
  await cardUp();
  const enter = async () => { for (const type of ["keyDown", "keyUp"]) await chrome.cdp.send("Input.dispatchKeyEvent", { type, key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, ...(type === "keyDown" ? { text: "\r" } : {}) }, user); };
  await press_("document.querySelector('#add')"); await keys("milk"); await enter(); await keys("bread"); await enter();
  await press_("document.querySelector('#q')"); await keys("tea"); await press_("document.querySelector('#sug')");
  await press_("document.querySelector('#second')");
  await press_("document.querySelector('#bar')");
  await sleep(200); await done();
  r = await turn;
  const wanted = "milk;bread;picked tea;second;";
  check("a click on a player's bar is reported, not saved as text to look for", /WARNING: 1 action/.test(txt(r)) && !/Loaded/.test(txt(r)), txt(r));
  check("the user did it all", (await js("log.textContent")) === wanted, await js("log.textContent"));
  await go("/");
  r = await call("browser_macro", { op: "run", name: "parts" });
  check("entries, a picked suggestion and web components replay", !r.isError && (await js("log.textContent")) === wanted, txt(r) + (await js("log.textContent")));

  // Back and an address typed in the browser itself, and a page's own Back link
  routes["/a"] = page("A", "<a href=/b>To B</a> <a href=/c>To C</a>");
  routes["/b"] = page("B", "<h1>B</h1>");
  routes["/c"] = page("C", "<button onclick='history.back()'>Go back</button>");
  await go("/a");
  turn = call("browser_macro", { op: "record", name: "back" });
  await cardUp();
  const link = async (sel, title) => { await press_(sel); for (let i = 0; i < 30 && (await js("document.title").catch(() => "")) !== title; i++) await sleep(100); await cardUp(); await sleep(500); };
  const toolbar = async (by) => { const h = await chrome.cdp.send("Page.getNavigationHistory", {}, user); await chrome.cdp.send("Page.navigateToHistoryEntry", { entryId: h.entries[h.currentIndex + by].id }, user); await sleep(700); await cardUp(); };
  await link("document.querySelector('a')", "B");
  await toolbar(-1);
  await link("document.querySelectorAll('a')[1]", "C");
  await link("document.querySelector('button')", "A");
  await chrome.cdp.send("Page.navigate", { url: `${origin}/b`, transitionType: "typed" }, user);
  await sleep(700); await cardUp();
  await toolbar(-1);
  await done();
  r = await turn;
  const did = JSON.parse(readFileSync(path.join(macros, "macros.json"), "utf8")).back.map((s) => s.action).join();
  check("Back and typed addresses are recorded, a page's own Back only once", did === "navigate,click,go_back,click,click,navigate,go_back", did + txt(r));
  await go("/");
  r = await call("browser_macro", { op: "run", name: "back" });
  await sleep(300);
  check("and replay", !r.isError && (await js("document.title")) === "A", txt(r));
} catch (e) {
  check("finished without an exception", false, e.stack);
} finally {
  await client.close().catch(() => undefined);
  await chrome.close();
  web.close();
  rmSync(macros, { recursive: true, force: true });
}
console.log(failed ? `\n${failed} FAILED` : "\nall passed");
process.exit(failed ? 1 : 0);
