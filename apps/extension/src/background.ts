import { cursorExpression } from "./cursor";
import {
  CAPABILITIES, type Cdp, type ConsoleEntry, type DialogInfo, type FrameSession, type NetEntry, type TabRow, type TabsApi,
  MAX_FULL_URL, createHandlers, pickHeaders, sanitizeUrl,
} from "./handlers";
import {
  ARMED_MAX_MS,
  DEFAULT_PORT,
  KEEPALIVE_MS,
  PONG_TIMEOUT_MS,
  WAKE_ALARM,
  backoffMs,
  cleanProfileName,
  friendlyAttachError,
  autoTarget,
  hostOf,
  isAutomatable,
  isTaken,
  isValidPort,
  pickServer,
} from "./policy";
import { isPairingCode, pairWith } from "./pairing";
import { isListening, parseServerInfo, probePort, scanPorts } from "./probe";
import type { ConnState, Push, Request, ServerInfo, Status } from "./types";

/**
 * MV3 service worker. Links ONE user-chosen tab to a local MCP server over ws://127.0.0.1:<port>.
 *
 * Connection model
 *  - Discovery: unless the user pinned a port, scan the server port range (GET /info) and pick a
 *    server (see pickServer). Several MCP clients can run side by side, each on its own port.
 *  - The debugger attaches only once a server answered, and detaches whenever the link drops, so
 *    Chrome's "started debugging this browser" banner means "an agent can drive this tab right now".
 *  - "Armed" (wanted) sessions keep retrying after a drop with a short, jittered backoff, for up to
 *    ARMED_MAX_MS (there is no pairing secret yet, so the wait is bounded). A 30 s chrome.alarm revives
 *    the worker if Chrome evicted it, and the session (also while still waiting for a first server)
 *    lives in chrome.storage.session so a restarted worker picks the tab back up.
 *  - A tiny keepalive ping doubles as a latency probe and dead-server detector.
 */

const MAX_CONSOLE = 500;
const PROTOCOL_VERSION = 2;
const OPEN_TIMEOUT_MS = 3_000;
const SLOW_AFTER_MS = 60_000; // armed with no server ever found: stop scanning every few seconds
const SLOW_RETRY_MS = 30_000;

/** Persisted so a restarted worker resumes: `since` = when the tab was armed or the link last dropped. */
type Session = { tabId: number; port?: number; linked: boolean; since: number; client: string | null };

class NoServerError extends Error {
  constructor(port?: number) {
    super(port ? `No MCP server answered on 127.0.0.1:${port}.` : "No MCP server found.");
  }
}
/** A server is there but another browser holds its link; automatic retries must not steal it. */
class BusyError extends NoServerError {}
class AttachError extends Error {}
const ATTACH_TIMEOUT_MS = 10_000;

/** Reject (as an AttachError) if `p` has not settled in `ms`: a hung page must not wedge the op queue. */
function withTimeout<T>(p: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AttachError(message)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer));
}

let state: ConnState = "idle";
let lastError: string | undefined;
let tabId: number | undefined;
let targetPort: number | undefined; // port to (re)connect to; undefined = scan for one
let userPinned = false;
let preferPort: number | undefined; // popup's pick: tried first among discovered servers, not pinned
let linkedClient: string | null = null; // MCP client name of the server we linked to (to follow it across a port change)
let activePort = DEFAULT_PORT;
let lastPort: number | undefined;
let ws: WebSocket | undefined;
let wanted = false; // the user wants this tab linked
let attempting = false;
let attempt = 0;
let since = 0; // epoch ms: armed, or link last dropped; bounds the wait (ARMED_MAX_MS)
let everLinked = false;
let attachedByUs = false;
let nextRetryAt: number | undefined;
let serverInfo: ServerInfo | undefined;
let rttMs: number | undefined;
let cursorOn = true;
let autoSites: string[] = []; // hosts the user chose to auto-connect (opt-in per site)
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
let pongTimer: ReturnType<typeof setTimeout> | undefined;
const consoleBuf: ConsoleEntry[] = [];
const APPROVAL_TIMEOUT_MS = 60_000;
/** One approval at a time (the server serialises state-changing actions); anything else is denied. */
let pendingApproval: { id: string; summary: string; settle: (ok: boolean) => void } | undefined;

function settleApproval(id: string, ok: boolean) {
  if (pendingApproval?.id === id) pendingApproval.settle(ok);
}

/** Show the request in the popup and wait for Approve/Deny; silence for a minute counts as Deny. */
function askUser(summary: string): Promise<boolean> {
  if (pendingApproval) return Promise.resolve(false);
  return new Promise<boolean>((resolve) => {
    const id = crypto.randomUUID();
    const timer = setTimeout(() => done(false), APPROVAL_TIMEOUT_MS);
    const done = (ok: boolean) => {
      clearTimeout(timer);
      if (pendingApproval?.id === id) pendingApproval = undefined;
      publish();
      resolve(ok);
    };
    pendingApproval = { id, summary, settle: done };
    publish();
    chrome.action.openPopup().catch(() => undefined); // not always allowed; the "?" badge still shows
  });
}

/** Out-of-process (cross-origin) iframes of the driven tab, each in its own flat debugger session. */
const frameSessions = new Map<string, FrameSession>();
const MAX_FRAME_SESSIONS = 30;
const AUTO_ATTACH = { autoAttach: true, waitForDebuggerOnStart: false, flatten: true, filter: [{ type: "iframe", exclude: false }] };
const FRAME_DOMAINS = ["Page", "Runtime", "DOM", "Accessibility"];

/** chrome.debugger takes a sessionId for child sessions (Chrome 125+); @types/chrome does not know it yet. */
const debuggee = (tab: number, sessionId?: string) => (sessionId ? { tabId: tab, sessionId } : { tabId: tab }) as chrome.debugger.Debuggee;

function onFrameAttached(parent: string | undefined, p: any) {
  const child = String(p?.sessionId ?? "");
  const tab = tabId;
  if (!child || tab === undefined || p?.targetInfo?.type !== "iframe" || frameSessions.size >= MAX_FRAME_SESSIONS) return;
  frameSessions.set(child, { sessionId: child, frameId: String(p.targetInfo.targetId), parentSessionId: parent });
  const send = (m: string, params?: object) => chrome.debugger.sendCommand(debuggee(tab, child), m, params).catch(() => undefined);
  // Nested cross-origin frames attach through their parent frame's session.
  void Promise.all(FRAME_DOMAINS.map((d) => send(`${d}.enable`))).then(() => send("Target.setAutoAttach", AUTO_ATTACH));
}

function onFrameDetached(sessionId: string) {
  frameSessions.delete(sessionId);
  for (const f of [...frameSessions.values()]) if (f.parentSessionId === sessionId) onFrameDetached(f.sessionId);
}

/** The JavaScript dialog blocking the driven tab, if any (alert, confirm, prompt, beforeunload). */
let openDialog: DialogInfo | undefined;
const dialogSubs = new Set<(d: DialogInfo) => void>();

/** When the AI last clicked or pressed a key: a tab with no opener created right after is its doing. */
let lastActionAt = 0;
const ADOPT_WINDOW_MS = 3_000;

/** Tabs the AI may see and use: the connected tab ("home") and tabs it opened itself. */
const ownedTabs = new Set<number>();
let homeTab: number | undefined;
const MAX_OWNED_TABS = 10;
const LOAD_WAIT_MS = 15_000;

async function tabRow(id: number): Promise<TabRow> {
  const t = await chrome.tabs.get(id);
  return { id, title: (t.title ?? "").slice(0, 120), url: (t.url ?? "").slice(0, 200), current: id === tabId };
}

/** The tab the AI was on before each tab it moved to: where to go back when a popup closes itself. */
const cameFrom = new Map<number, number>();
/** Settles when the link has moved off a closed tab, or is back on one Chrome let go of; requests wait for it. */
let recovering: Promise<void> = Promise.resolve();
/** Said to the AI with its next result (the tab changed under it). */
let notice: string | undefined;

/** Chrome stops painting, and holds back input for, a window that is minimised or fully covered. */
async function bringToFront(): Promise<void> {
  if (tabId === undefined) return;
  const t = await chrome.tabs.update(tabId, { active: true });
  if (!t) return;
  const w = await chrome.windows.get(t.windowId);
  await chrome.windows.update(t.windowId, { focused: true, ...(w.state === "minimized" ? { state: "normal" as const } : {}) });
  await new Promise((r) => setTimeout(r, 200)); // let it draw
}

/** Shrink a screenshot here, so it is captured exactly like a full-size one (see browser_screenshot). */
async function resizePng(data: string, width: number): Promise<string> {
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const full = await createImageBitmap(new Blob([bytes], { type: "image/png" }));
  const canvas = new OffscreenCanvas(width, Math.max(1, Math.round((full.height * width) / full.width)));
  const g = canvas.getContext("2d")!;
  g.imageSmoothingQuality = "high";
  g.drawImage(full, 0, 0, canvas.width, canvas.height);
  full.close();
  const out = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
  let bin = "";
  for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode(...out.subarray(i, i + 0x8000));
  return btoa(bin);
}

/** Move the debugger and the AI's attention to another owned tab (refs and logs do not carry over). */
async function retarget(newId: number): Promise<void> {
  const old = tabId;
  await releaseTab();
  tabId = newId;
  if (old !== undefined && old !== newId) cameFrom.set(newId, old);
  openDialog = undefined;
  consoleBuf.length = 0;
  pageUrl = undefined;
  clearNetwork();
  handlers = newHandlers();
  try {
    await withTimeout(prepareTab(newId), ATTACH_TIMEOUT_MS, "The tab did not respond to the debugger.");
  } catch (e) {
    if (old !== undefined) {
      tabId = old; // put the AI back where it was rather than leave it attached to nothing
      handlers = newHandlers();
      await prepareTab(old).catch(() => undefined);
    }
    throw e;
  }
  // Show the tab: Chrome stops painting background tabs, so screenshots came back blank and
  // lazy (IntersectionObserver) widgets never loaded.
  await chrome.tabs.update(newId, { active: true }).catch(() => undefined);
  await saveSession();
  publish();
}

const tabsApi: TabsApi = {
  async list() {
    const rows: TabRow[] = [];
    for (const id of [...ownedTabs]) {
      try {
        rows.push(await tabRow(id));
      } catch {
        ownedTabs.delete(id); // closed by the user
      }
    }
    return rows;
  },
  async open(url) {
    if (ownedTabs.size >= MAX_OWNED_TABS) throw new Error(`At most ${MAX_OWNED_TABS} tabs at once; close one first.`);
    const t = await chrome.tabs.create({ url, active: false });
    if (t.id === undefined) throw new Error("Chrome did not open the tab.");
    ownedTabs.add(t.id);
    await retarget(t.id);
    const until = Date.now() + LOAD_WAIT_MS;
    while (Date.now() < until && (await chrome.tabs.get(t.id)).status !== "complete") {
      await new Promise((r) => setTimeout(r, 150));
    }
    return tabRow(t.id);
  },
  async switchTo(id) {
    if (!ownedTabs.has(id)) throw new Error(`Tab ${id} is not one Jolt may use. Call list first.`);
    if (id !== tabId) await retarget(id);
    return tabRow(id);
  },
  async close(id) {
    if (!ownedTabs.has(id)) throw new Error(`Tab ${id} is not one Jolt may use. Call list first.`);
    if (id === homeTab) throw new Error("This is the tab you connected; only you can close it.");
    if (id === tabId && homeTab !== undefined) await retarget(homeTab);
    ownedTabs.delete(id);
    await chrome.tabs.remove(id).catch(() => undefined);
  },
};

const MAX_NETWORK = 300;
const netBuf: (NetEntry & { id: string; t0: number })[] = [];
const netById = new Map<string, (typeof netBuf)[number]>();
const waiters = new Map<string, Set<(params: unknown) => void>>();

/** connect / disconnect / resume / retry must never interleave. */
let opChain: Promise<unknown> = Promise.resolve();
function serial<T>(fn: () => Promise<T>): Promise<T> {
  const run = opChain.then(fn, fn);
  opChain = run.catch(() => undefined);
  return run;
}

const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

// ── status, badge, push ─────────────────────────────────────────────────────────────────────────

function status(): Status {
  const waiting = state === "waiting";
  return {
    state,
    tabId,
    port: activePort,
    pinned: userPinned,
    error: lastError,
    server: serverInfo,
    rttMs,
    attempt: waiting ? attempt : undefined,
    nextRetryAt: waiting ? nextRetryAt : undefined,
    approval: pendingApproval ? { id: pendingApproval.id, summary: pendingApproval.summary } : undefined,
  };
}

const BADGE: Record<ConnState, { text: string; bg: string; title: string }> = {
  idle: { text: "", bg: "#475069", title: "Not connected" },
  connecting: { text: "…", bg: "#FFB020", title: "Connecting…" },
  waiting: { text: "…", bg: "#FFB020", title: "Waiting for an MCP client…" },
  connected: { text: "ON", bg: "#C6FF3D", title: "Connected" },
  error: { text: "!", bg: "#FF5C5C", title: "Connection problem" },
};

function publish() {
  const b = BADGE[state];
  void chrome.action.setBadgeText({ text: pendingApproval ? "?" : b.text });
  void chrome.action.setBadgeBackgroundColor({ color: pendingApproval ? "#FFB020" : b.bg });
  void chrome.action.setBadgeTextColor({ color: "#0B0D10" });
  void chrome.action.setTitle({ title: `Jolt: ${b.title}` });
  const push: Push = { type: "status", status: status() };
  chrome.runtime.sendMessage(push).catch(() => undefined); // no popup open => no receiver
}

function setState(next: ConnState, error?: string) {
  state = next;
  lastError = error;
  publish();
}

// ── CDP plumbing ────────────────────────────────────────────────────────────────────────────────

let pageUrl: string | undefined; // main-frame URL of the driven tab, stamped on console entries

function pushConsole(entry: ConsoleEntry) {
  consoleBuf.push(pageUrl ? { ...entry, url: pageUrl } : entry);
  if (consoleBuf.length > MAX_CONSOLE) consoleBuf.shift();
}

const cdp: Cdp = {
  send: (method, params, sessionId) => {
    if (tabId === undefined) return Promise.reject(new Error("No tab is connected"));
    return chrome.debugger.sendCommand(debuggee(tabId, sessionId), method, params) as Promise<any>;
  },
  frames: () => [...frameSessions.values()],
  once: (methods, timeoutMs, match, sessionId) =>
    new Promise((resolve, reject) => {
      // Events of a child session are keyed "<session>|<method>".
      const names = (Array.isArray(methods) ? methods : [methods]).map((m) => (sessionId ? `${sessionId}|${m}` : m));
      const done = (v: unknown) => {
        if (match && !match(v)) return; // not the event we wait for: keep listening
        cleanup();
        resolve(v);
      };
      const cleanup = () => {
        clearTimeout(timer);
        for (const n of names) waiters.get(n)?.delete(done);
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`timed out waiting for ${names.join(" or ")}`));
      }, timeoutMs);
      for (const n of names) {
        const set = waiters.get(n) ?? new Set();
        waiters.set(n, set);
        set.add(done);
      }
    }),
  tab: async () => {
    if (tabId === undefined) throw new Error("No tab is connected");
    const t = await chrome.tabs.get(tabId);
    return { url: t.url ?? "", title: t.title ?? "" };
  },
};

function clearNetwork() {
  netBuf.length = 0;
  netById.clear();
}

/** Track requests from Network.* events; only the fields a debugging agent needs, URLs sanitised. */
function onNetworkEvent(method: string, p: any) {
  if (method === "Network.requestWillBeSent") {
    const raw = String(p.request?.url ?? "");
    const entry = {
      id: String(p.requestId),
      t0: Number(p.timestamp) || 0,
      method: String(p.request?.method ?? "GET"),
      url: sanitizeUrl(raw),
      fullUrl: raw.length > sanitizeUrl(raw).length ? sanitizeUrl(raw, MAX_FULL_URL) : undefined,
      type: String(p.type ?? "Other"),
      timestamp: Date.now(),
    };
    netBuf.push(entry);
    netById.set(entry.id, entry);
    while (netBuf.length > MAX_NETWORK) netById.delete(netBuf.shift()!.id);
    return;
  }
  const e = netById.get(String(p.requestId));
  if (!e) return;
  if (method === "Network.responseReceived") {
    e.status = Number(p.response?.status) || undefined;
    e.headers = pickHeaders(p.response?.headers);
  }
  else if (method === "Network.loadingFinished") e.ms = Math.max(0, Math.round((Number(p.timestamp) - e.t0) * 1000));
  else if (method === "Network.loadingFailed") e.failed = String(p.errorText ?? "failed").slice(0, 100);
}

const newHandlers = () =>
  createHandlers({
    cdp,
    consoleLog: () => [...consoleBuf],
    networkLog: () => netBuf.map(({ t0: _t0, ...rest }) => rest),
    approve: askUser,
    tabs: tabsApi,
    showCursor: () => cursorOn,
    dialog: () => openDialog,
    onDialog: (cb) => {
      dialogSubs.add(cb);
      return () => dialogSubs.delete(cb);
    },
    nextRef: () => ++refSeq,
    bringToFront,
    resizePng,
  });
/** Shared by every tab's handlers: a ref number is never reused within this worker's life. */
let refSeq = 0;
// Recreated on every connect so element refs never carry over between tabs/sessions.
let handlers = newHandlers();

chrome.debugger.onEvent.addListener((source, method, params) => {
  if (source.tabId !== tabId) return;
  const sid = (source as { sessionId?: string }).sessionId;
  const p = params as any;
  if (method === "Target.attachedToTarget") return onFrameAttached(sid, p);
  if (method === "Target.detachedFromTarget") return onFrameDetached(String(p?.sessionId));
  if (method === "Page.javascriptDialogOpening") {
    openDialog = { type: String(p?.type ?? "alert"), message: String(p?.message ?? ""), sessionId: sid };
    for (const fn of [...dialogSubs]) fn(openDialog);
  } else if (method === "Page.javascriptDialogClosed") {
    openDialog = undefined;
  }
  for (const fn of [...(waiters.get(sid ? `${sid}|${method}` : method) ?? [])]) fn(params);
  if (sid) return; // console, network and navigation are tracked for the page itself only
  if (method.startsWith("Network.")) onNetworkEvent(method, p);
  else if (method === "Page.frameNavigated" && p.frame && !p.frame.parentId) {
    // New document in the driven tab: drop the old page's console output.
    pageUrl = String(p.frame.url ?? "");
    consoleBuf.length = 0;
  } else if (method === "Runtime.consoleAPICalled") {
    const text = (p.args ?? []).map((a: any) => a.value ?? a.description ?? "").join(" ");
    pushConsole({ type: p.type, text: String(text).slice(0, 2000), timestamp: Date.now() });
  } else if (method === "Runtime.exceptionThrown") {
    pushConsole({
      type: "error",
      text: String(p.exceptionDetails?.exception?.description ?? p.exceptionDetails?.text ?? "").slice(0, 2000),
      timestamp: Date.now(),
    });
  } else if (method === "Log.entryAdded") {
    pushConsole({ type: p.entry.level, text: String(p.entry.text).slice(0, 2000), timestamp: Date.now() });
  }
});

/**
 * Chrome let go of the driven tab without the user asking: it closed (a lookup or sign-in popup that
 * closes itself), or its page was swapped during a cross-site sign-in. Stay linked: go back to the tab
 * the AI came from, or attach again. Only when neither works is the link dropped.
 */
async function recoverTab(id: number): Promise<void> {
  if (tabId !== id || !wanted) return;
  try {
    // Chrome reports the detach a moment before a closing tab is gone, so look again before giving up.
    for (let i = 0; ; i++) {
      const open = await chrome.tabs.get(id).catch(() => undefined);
      if (!open) break;
      try {
        await withTimeout(prepareTab(id), ATTACH_TIMEOUT_MS, "The tab did not respond to the debugger.");
        notice = `Chrome detached from the tab for a moment; Jolt reconnected to it (${hostOf(open.url) ?? "page"}).`;
        return;
      } catch (e) {
        if (i >= 5) throw e;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    if (id === homeTab) throw new Error("the connected tab was closed"); // closing it is how a user stops
    ownedTabs.delete(id);
    const back = [cameFrom.get(id), homeTab].find((t) => t !== undefined && ownedTabs.has(t));
    if (back === undefined) throw new Error("no tab to go back to");
    tabId = undefined; // nothing left to detach from
    await retarget(back);
    notice = `The tab you were on closed itself; Jolt is back on tab ${back}. Take a new snapshot.`;
  } catch {
    tabId ??= id;
    await disconnectNow();
  }
}
function startRecovery(id: number) {
  recovering = serial(() => recoverTab(id)).catch(() => undefined);
}

chrome.debugger.onDetach.addListener((source, reason) => {
  const id = source.tabId;
  if (id === undefined || id !== tabId || !attachedByUs) return;
  attachedByUs = false;
  if (reason !== "canceled_by_user") return startRecovery(id);
  // The user dismissed Chrome's debugging banner: a deliberate stop.
  // Re-check inside the queue: by the time it runs the user may have moved on to another tab.
  void serial(async () => {
    if (tabId === id) await disconnectNow();
  });
});
// A popup or tab opened BY a tab Jolt may use (window.open, OAuth sign-in windows) is adopted, so the
// AI can follow the flow with browser_tabs. Tabs with no owned opener stay out of reach.
// Links opened with rel=noopener (Gmail does this) have no opener: adopt a tab created in the driven
// tab's window right after the AI clicked or pressed a key.
chrome.tabs.onCreated.addListener((tab) => {
  const id = tab.id;
  if (!wanted || id === undefined || ownedTabs.size >= MAX_OWNED_TABS) return;
  if (tab.openerTabId !== undefined) {
    if (ownedTabs.has(tab.openerTabId)) ownedTabs.add(id);
    return;
  }
  const driven = tabId;
  if (driven === undefined || Date.now() - lastActionAt > ADOPT_WINDOW_MS) return;
  chrome.tabs
    .get(driven)
    .then((t) => {
      if (t.windowId === tab.windowId && ownedTabs.size < MAX_OWNED_TABS) ownedTabs.add(id);
    })
    .catch(() => undefined);
});
chrome.tabs.onRemoved.addListener((id) => {
  ownedTabs.delete(id);
  if (id === tabId) startRecovery(id);
  else cameFrom.delete(id);
});

function saveSession(): Promise<void> {
  if (tabId === undefined) return Promise.resolve();
  const session: Session = { tabId, port: targetPort, linked: everLinked, since, client: linkedClient };
  return chrome.storage.session.set({ session }).catch(() => undefined);
}

/**
 * Does THIS extension hold the debugger on the tab? getTargets().attached is true for any client
 * (DevTools included), so ask the debugger itself: a harmless command only succeeds for the owner.
 */
async function weHold(target: number): Promise<boolean> {
  try {
    await chrome.debugger.sendCommand({ tabId: target }, "Runtime.evaluate", { expression: "0", silent: true });
    return true;
  } catch {
    return false;
  }
}

/** Attach (unless a restarted worker already holds the tab) and enable the CDP domains we use. */
async function prepareTab(target: number): Promise<void> {
  try {
    if (!(await weHold(target))) {
      await chrome.debugger.attach({ tabId: target }, "1.3");
      consoleBuf.length = 0; // enabling domains replays old console output
      clearNetwork();
    }
    attachedByUs = true;
    frameSessions.clear();
    openDialog = undefined;
    await Promise.all(
      ["Page", "Runtime", "DOM", "Accessibility", "Log", "Network"].map((d) =>
        chrome.debugger.sendCommand({ tabId: target }, `${d}.enable`),
      ),
    );
    // Best effort, never fatal: cross-origin iframes (embedded apps, editors) as child sessions, and
    // a page that believes it has focus even when the window does not (focus-only widgets, clipboard).
    await chrome.debugger.sendCommand({ tabId: target }, "Target.setAutoAttach", AUTO_ATTACH).catch(() => undefined);
    await chrome.debugger.sendCommand({ tabId: target }, "Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => undefined);
  } catch (e) {
    throw new AttachError(friendlyAttachError(errText(e)));
  }
}

/** Remove the cursor and let go of the tab (hides Chrome's debugging banner). */
async function releaseTab() {
  const id = tabId;
  if (id === undefined) return;
  if (attachedByUs) {
    // Not awaited: a hung page (open alert()) must never block the detach below.
    chrome.debugger
      .sendCommand({ tabId: id }, "Runtime.evaluate", { expression: cursorExpression("remove", 0, 0), silent: true })
      .catch(() => undefined);
  }
  attachedByUs = false;
  frameSessions.clear();
  openDialog = undefined;
  // Always detach (errors ignored): if our flag ever disagreed with reality the banner must still go.
  await chrome.debugger.detach({ tabId: id }).catch(() => undefined);
}

// ── socket ──────────────────────────────────────────────────────────────────────────────────────

function respond(socket: WebSocket, id: string, body: { result?: unknown; error?: string }) {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "messageResponse", payload: { requestId: id, ...body, notice } }));
  notice = undefined;
}

async function onFrame(socket: WebSocket, raw: unknown, ready: Promise<void>) {
  let msg: { id?: unknown; type?: unknown; payload?: any };
  try {
    msg = JSON.parse(String(raw));
  } catch {
    return;
  }
  if (typeof msg.id !== "string") {
    // Notifications from the server (no id): welcome, pong.
    if (msg.type === "welcome") {
      const info = parseServerInfo(msg.payload, activePort); // untrusted: must describe the port we are on
      if (info) {
        serverInfo = info;
        linkedClient = info.client;
        if (everLinked) void saveSession();
        publish();
      }
    } else if (msg.type === "pong") {
      clearTimeout(pongTimer);
      if (typeof msg.payload?.t === "number") {
        rttMs = Math.max(0, Math.round((performance.now() - msg.payload.t) * 10) / 10);
        publish();
      }
    }
    return;
  }
  if (typeof msg.type !== "string") return;
  if (!Object.hasOwn(handlers, msg.type)) {
    respond(socket, msg.id, { error: `Unsupported message type "${msg.type}"` });
    return;
  }
  try {
    await ready; // requests can arrive before the debugger is attached
    await recovering; // ... or while moving off a tab that just closed
  } catch (e) {
    respond(socket, msg.id, { error: errText(e) });
    return;
  }
  const payload = msg.payload && typeof msg.payload === "object" ? (msg.payload as Record<string, unknown>) : {};
  if (/^browser_(click|press_key)/.test(msg.type)) lastActionAt = Date.now();
  try {
    respond(socket, msg.id, { result: await handlers[msg.type](payload) });
  } catch (e) {
    await recovering; // the action may have closed its own tab: say where Jolt is now along with the error
    // Chrome refuses automation on its own pages (Chrome Web Store, chrome://) even while attached;
    // say so instead of passing on a bare protocol error the AI would keep retrying.
    const url = tabId === undefined ? undefined : await chrome.tabs.get(tabId).then((t) => t.url).catch(() => undefined);
    const blocked = url !== undefined && !isAutomatable(url);
    respond(socket, msg.id, {
      error: blocked
        ? `BLOCKED_BY_CHROME: Chrome does not let extensions control this page (${hostOf(url) ?? url.split(":")[0]}). Ask the user to do this step by hand, or navigate to a normal website.`
        : errText(e),
    });
  }
}

function stopKeepalive() {
  clearInterval(keepaliveTimer);
  clearTimeout(pongTimer);
  keepaliveTimer = undefined;
  pongTimer = undefined;
}

function ping(socket: WebSocket) {
  if (socket.readyState !== WebSocket.OPEN) return;
  socket.send(JSON.stringify({ type: "ping", t: performance.now() }));
  // Only servers that introduced themselves (welcome) are known to answer; never penalise older ones.
  if (serverInfo) {
    clearTimeout(pongTimer);
    pongTimer = setTimeout(() => lost(socket), PONG_TIMEOUT_MS);
  }
}

function startKeepalive(socket: WebSocket) {
  stopKeepalive();
  ping(socket);
  keepaliveTimer = setInterval(() => ping(socket), KEEPALIVE_MS);
}

/** Secret from `scripts/pair.mjs`; when set, every server must prove it knows it. */
let pairingCode: string | undefined;
/** Random, saved once: tells this Chrome profile apart when several link to one server. */
let profileId = "";
/** What the user calls this profile (popup, Advanced); shown to the AI by browser_profiles. */
let profileName = "";

function helloFrame(): string {
  const profile = profileId ? { id: profileId, name: profileName || `Profile ${profileId.slice(0, 4)}` } : undefined;
  return JSON.stringify({ type: "hello", payload: { protocolVersion: PROTOCOL_VERSION, version: chrome.runtime.getManifest().version, capabilities: [...CAPABILITIES], profile } });
}

function openSocket(port: number): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}`);
    const timer = setTimeout(() => {
      socket.onopen = socket.onerror = null;
      socket.close();
      reject(new NoServerError(port));
    }, OPEN_TIMEOUT_MS);
    socket.onopen = () => {
      clearTimeout(timer);
      resolve(socket);
    };
    socket.onerror = () => {
      clearTimeout(timer);
      reject(new NoServerError(port));
    };
  });
}

/** The link dropped (server gone, dead, or restarted): free the tab and start looking again. */
function lost(socket: WebSocket) {
  if (ws !== socket) return;
  ws = undefined;
  stopKeepalive();
  rttMs = undefined;
  try {
    socket.close();
  } catch {
    /* already closed */
  }
  if (!wanted || attempting) return; // an attempt in flight handles its own failure
  since = Date.now(); // the wait for this server starts now
  void saveSession();
  void serial(async () => {
    if (!wanted || ws) return;
    await releaseTab();
    scheduleRetry(); // short, jittered delay: a flapping server must not cause a tight loop
  });
}

// ── connect / retry / disconnect ────────────────────────────────────────────────────────────────

/**
 * Decide which server to link to. Throws NoServerError (nothing there yet) or BusyError (another
 * browser holds that server's link and `takeover` is false).
 */
async function findServer(takeover: boolean): Promise<{ port: number; info?: ServerInfo }> {
  let info: ServerInfo | undefined;
  let port: number;
  if (targetPort === undefined) {
    info = pickServer(await scanPorts(), preferPort ?? lastPort);
    if (!info) throw new NoServerError();
    port = info.port;
  } else {
    port = targetPort;
    info = (await probePort(port)) ?? undefined;
    if (!info && !userPinned && linkedClient) {
      // Our server may be back on another port (a restart takes the lowest free one). Follow the SAME
      // kind of client, never an arbitrary one.
      const same = (await scanPorts()).filter((s) => s.client === linkedClient && (takeover || !isTaken(s)));
      info = pickServer(same);
      if (info) port = info.port;
    }
    // A server without /info (the original Browser MCP) is fine on a port the user chose.
    if (!info && !(await isListening(port))) throw new NoServerError(port);
  }
  // Never steal a live link on an automatic retry: two armed browsers would swap it back and forth.
  if (info && isTaken(info) && !takeover) throw new BusyError(port);
  return { port, info };
}

/** `takeover`: the user pressed Connect, so a server another browser is using may be taken over. */
async function attemptConnect(takeover = false): Promise<void> {
  const target = tabId;
  if (target === undefined) throw new Error("No tab is connected");
  attempting = true;
  try {
    // Always ask over HTTP first: a failed WebSocket connect makes Chrome delay the next ones for
    // seconds, so the socket is only opened once we know a server is there (see probe.ts).
    const { port, info } = await findServer(takeover);
    const socket = await openSocket(port);
    // Start the handshake synchronously so the server's challenge cannot beat the listener.
    const paired = pairingCode ? pairWith(socket, pairingCode) : undefined;
    paired?.catch(() => undefined);
    if (!paired && info?.pairing) {
      socket.close();
      throw new Error("This Jolt server requires a pairing code. Run `node scripts/pair.mjs` and paste it in the popup (Advanced).");
    }
    try {
      await paired;
    } catch (e) {
      socket.close();
      throw e;
    }
    serverInfo = info; // refreshed by the server's welcome frame once hello is sent
    linkedClient = info?.client ?? linkedClient;
    ws = socket;
    activePort = port;
    const ready = withTimeout(
      prepareTab(target),
      ATTACH_TIMEOUT_MS,
      "The page did not respond to the debugger. Close any open dialog on it and try again.",
    );
    ready.catch(() => undefined); // surfaced below and per request; never an unhandled rejection
    socket.onmessage = (ev) => void onFrame(socket, ev.data, ready);
    socket.onclose = socket.onerror = () => lost(socket);
    // Announce capabilities right away (they do not depend on the attach): a tool call parked in the
    // server's grace wait wakes at socket open and must already see them. Requests wait on `ready`.
    socket.send(
      helloFrame(),
    );
    try {
      await ready;
    } catch (e) {
      ws = undefined;
      socket.onclose = socket.onerror = null;
      socket.close();
      throw e;
    }
    if (ws !== socket) throw new NoServerError(port); // dropped while attaching
    targetPort = port; // stay on this server from now on
    everLinked = true;
    attempt = 0;
    nextRetryAt = undefined;
    lastPort = port;
    startKeepalive(socket);
    since = Date.now();
    await saveSession();
    await chrome.storage.local.set({ lastPort: port });
    if (ws !== socket) throw new NoServerError(port); // dropped during the awaits above
    setState("connected");
  } catch (e) {
    // Dropped mid-attach: do not leave the debugger on the tab while the UI says "waiting".
    if (e instanceof NoServerError) await releaseTab();
    throw e;
  } finally {
    attempting = false;
  }
}

function scheduleRetry(immediate = false) {
  if (!wanted) return;
  clearTimeout(retryTimer);
  const slow = !everLinked && !userPinned && Date.now() - since > SLOW_AFTER_MS;
  const delay = immediate ? 0 : slow ? SLOW_RETRY_MS : backoffMs(attempt);
  if (!immediate) attempt++;
  nextRetryAt = Date.now() + delay;
  setState("waiting");
  retryTimer = setTimeout(() => void serial(retryNow), delay);
}

async function retryNow() {
  if (!wanted || ws || attempting) return;
  clearTimeout(retryTimer);
  if (Date.now() - since > ARMED_MAX_MS) {
    const mins = Math.round(ARMED_MAX_MS / 60_000);
    await failHard(
      everLinked
        ? `The MCP client has been gone for ${mins} minutes, so this tab was released. Press Connect when you are ready.`
        : `No MCP client started within ${mins} minutes, so this tab was released. Press Connect to try again.`,
    );
    return;
  }
  try {
    await attemptConnect();
  } catch (e) {
    if (!wanted) return;
    if (e instanceof NoServerError) scheduleRetry();
    else await failHard(errText(e));
  }
}

async function failHard(message: string) {
  await disconnectNow();
  setState("error", message);
}

async function connectNow(targetTab: number, requestedPort?: number, prefer?: number) {
  if (wanted || state !== "idle") await disconnectNow(); // switching tabs/servers
  if (requestedPort !== undefined && !isValidPort(requestedPort)) {
    throw new Error("Port must be between 1024 and 65535.");
  }
  consoleBuf.length = 0; // never expose another tab's/session's console output
  pageUrl = undefined;
  handlers = newHandlers();
  tabId = targetTab;
  homeTab = targetTab;
  ownedTabs.clear();
  ownedTabs.add(targetTab);
  targetPort = requestedPort;
  userPinned = requestedPort !== undefined;
  preferPort = isValidPort(prefer) ? prefer : undefined;
  activePort = requestedPort ?? preferPort ?? lastPort ?? DEFAULT_PORT;
  wanted = true;
  attempt = 0;
  since = Date.now();
  everLinked = false;
  linkedClient = null;
  serverInfo = undefined;
  await saveSession(); // so "Connect and wait" survives Chrome evicting the worker
  await chrome.alarms.create(WAKE_ALARM, { periodInMinutes: 0.5 });
  setState("connecting");
  try {
    await attemptConnect(true);
  } catch (e) {
    if (e instanceof NoServerError) {
      scheduleRetry(); // armed: the tab joins the moment a server appears
      return;
    }
    await failHard(errText(e));
    throw e;
  }
}

async function disconnectNow() {
  wanted = false;
  clearTimeout(retryTimer);
  retryTimer = undefined;
  nextRetryAt = undefined;
  stopKeepalive();
  const socket = ws;
  ws = undefined;
  if (socket) {
    try {
      // Tells the server this was on purpose, so it does not wait around for a reconnect.
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "bye" }));
    } catch {
      /* closing anyway */
    }
    socket.onclose = socket.onerror = null;
    socket.close();
  }
  await releaseTab();
  tabId = undefined;
  homeTab = undefined;
  notice = undefined;
  cameFrom.clear();
  ownedTabs.clear();
  targetPort = undefined;
  userPinned = false;
  preferPort = undefined;
  linkedClient = null;
  serverInfo = undefined;
  rttMs = undefined;
  everLinked = false;
  attempt = 0;
  consoleBuf.length = 0;
  waiters.clear();
  await chrome.storage.session.remove("session").catch(() => undefined);
  await chrome.alarms.clear(WAKE_ALARM).catch(() => undefined);
  setState("idle");
}

/** Worker restarted (or Chrome woke it) while a tab was armed or linked: pick the tab back up. */
async function resumeNow() {
  if (wanted) return;
  const { session } = (await chrome.storage.session.get("session")) as { session?: Session };
  const tab = session ? await chrome.tabs.get(session.tabId).catch(() => undefined) : undefined;
  if (!session || !tab) {
    // Nothing to resume: make sure the wake-up alarm does not keep firing for a session that is gone.
    if (session) await chrome.storage.session.remove("session");
    await chrome.alarms.clear(WAKE_ALARM).catch(() => undefined);
    return;
  }
  tabId = session.tabId;
  homeTab = session.tabId;
  ownedTabs.add(session.tabId);
  targetPort = session.port;
  linkedClient = session.client ?? null;
  activePort = session.port ?? lastPort ?? DEFAULT_PORT;
  wanted = true;
  everLinked = session.linked;
  since = session.since;
  attempt = 0;
  handlers = newHandlers();
  attachedByUs = await weHold(session.tabId);
  scheduleRetry(true);
}

// ── events ──────────────────────────────────────────────────────────────────────────────────────

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== WAKE_ALARM) return;
  void serial(async () => {
    await resumeNow();
    await retryNow();
  });
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.profileName) {
    profileName = cleanProfileName(changes.profileName.newValue);
    if (ws?.readyState === WebSocket.OPEN) ws.send(helloFrame()); // the server renames this profile
  }
  if (area === "local" && changes.pairingCode) {
    pairingCode = isPairingCode(changes.pairingCode.newValue) ? changes.pairingCode.newValue : undefined;
  }
  if (area === "local" && changes.autoSites) {
    autoSites = Array.isArray(changes.autoSites.newValue) ? changes.autoSites.newValue.filter((h: unknown) => typeof h === "string") : [];
  }
  if (area !== "local" || !changes.showCursor) return;
  cursorOn = changes.showCursor.newValue !== false;
  if (!cursorOn && attachedByUs) {
    cdp.send("Runtime.evaluate", { expression: cursorExpression("remove", 0, 0), silent: true }).catch(() => undefined);
  }
});

// Registered before the initial resume so a popup status query is answered after it settles.
const ready = serial(async () => {
  const saved = (await chrome.storage.local.get(["showCursor", "lastPort", "pairingCode", "autoSites", "profileId", "profileName"])) as {
    profileId?: string;
    profileName?: string;
    autoSites?: string[];
    showCursor?: boolean;
    lastPort?: number;
    pairingCode?: string;
  };
  cursorOn = saved.showCursor !== false;
  autoSites = Array.isArray(saved.autoSites) ? saved.autoSites.filter((h) => typeof h === "string") : [];
  pairingCode = isPairingCode(saved.pairingCode) ? saved.pairingCode : undefined;
  profileName = cleanProfileName(saved.profileName);
  if (typeof saved.profileId === "string" && /^[\w-]{8,64}$/.test(saved.profileId)) profileId = saved.profileId;
  else {
    profileId = crypto.randomUUID().replace(/-/g, "").slice(0, 12);
    await chrome.storage.local.set({ profileId });
  }
  lastPort = isValidPort(saved.lastPort) ? saved.lastPort : undefined;
  await resumeNow();
  publish();
}).catch(() => undefined); // a failed init must not leave the popup waiting forever

/** Opt-in auto-connect: a listed site that finishes loading joins a free, unambiguous server by itself. */
chrome.tabs.onUpdated.addListener((id, info, tab) => {
  if (info.status !== "complete") return;
  const host = hostOf(tab.url);
  if (!host || !autoSites.includes(host)) return;
  void serial(async () => {
    if (wanted || state !== "idle" || !isAutomatable(tab.url)) return;
    const target = autoTarget(await scanPorts());
    if (target) await connectNow(id, undefined, target.port).catch(() => undefined);
  });
});

chrome.runtime.onMessage.addListener((msg: Request, _sender, sendResponse) => {
  (async () => {
    await ready;
    switch (msg?.type) {
      case "connect":
        try {
          await serial(() =>
            connectNow(Number(msg.tabId), msg.port ? Number(msg.port) : undefined, msg.prefer ? Number(msg.prefer) : undefined),
          );
        } catch {
          /* surfaced through status */
        }
        break;
      case "disconnect":
        await serial(disconnectNow);
        break;
      case "retry":
        await serial(retryNow);
        break;
      case "approve":
        // Deliberately outside serial(): the action waiting on this answer is itself in flight.
        if (typeof msg.id === "string") settleApproval(msg.id, msg.ok === true);
        break;
      case "scan":
        sendResponse({ ...status(), servers: await scanPorts() });
        return;
      case "status":
        if (ws && state === "connected") ping(ws); // fresh latency for the popup
        break;
    }
    sendResponse(status());
  })();
  return true; // async response
});
