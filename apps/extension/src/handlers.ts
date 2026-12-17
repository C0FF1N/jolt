import { type AXNode, DEFAULT_LIMITS, type SnapshotLimits, buildSnapshot } from "./aria";
import { type CursorMode, cursorExpression } from "./cursor";
import { resolveChord } from "./keys";

/** The only browser surface the handlers need; implemented over chrome.debugger / chrome.tabs. */
export interface Cdp {
  /** `sessionId`: a child session (cross-origin iframe); omitted = the tab itself. */
  send<T = any>(method: string, params?: Record<string, unknown>, sessionId?: string): Promise<T>;
  /** Resolves with the next event named any of `methods` (for which `match` holds), or rejects after timeoutMs. */
  once(methods: string | string[], timeoutMs: number, match?: (params: any) => boolean, sessionId?: string): Promise<unknown>;
  tab(): Promise<{ url: string; title: string }>;
  /** Debugger sessions of out-of-process (cross-origin) iframes, parents before children. */
  frames?(): FrameSession[];
}

export type FrameSession = { sessionId: string; frameId: string; parentSessionId?: string };

/** A JavaScript dialog (alert, confirm, prompt, beforeunload) that blocks the page until answered. */
export type DialogInfo = { type: string; message: string; sessionId?: string };

export function dialogError(d: DialogInfo): Error {
  const what = d.type === "beforeunload" ? 'a "Leave site?" (beforeunload)' : `a ${d.type}`;
  const msg = d.message ? ` saying "${d.message.slice(0, 200)}"` : "";
  return new Error(
    `DIALOG_OPEN: the page opened ${what} dialog${msg}. The page is frozen until it is answered: call browser_dialog with accept true or false.`,
  );
}

/** Response headers worth showing; cookies and credentials never leave the extension. */
const DROP_HEADER = /^(set-cookie|cookie|authorization|proxy-authorization)$/i;
export function pickHeaders(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>).slice(0, 40)) {
    if (DROP_HEADER.test(k)) continue;
    out[k.toLowerCase()] = SECRET_PARAM.test(k) ? "***" : String(v).slice(0, 200);
  }
  return out;
}

/** Bodies of these requests are never returned: they tend to carry tokens or credentials. */
export const SENSITIVE_URL = /auth|token|login|logon|signin|sign-in|oauth|session|passw|credential|secret/i;
const MAX_BODY = 100_000;

/** `url`: the page the message came from (the buffer is cleared when the main frame navigates). */
export type ConsoleEntry = { type: string; text: string; timestamp: number; url?: string };

/** One page request, as seen by the Network domain. Bodies are fetched on demand (browser_get_response). */
export type NetEntry = {
  /** CDP request id, for browser_get_network {responseOf}. */
  id?: string;
  /** Response headers (cookies and credentials removed), when received. */
  headers?: Record<string, string>;
  method: string;
  url: string;
  type: string;
  status?: number;
  failed?: string;
  ms?: number;
  timestamp: number;
};

const SECRET_PARAM = /token|key|secret|passw|auth|session|sig|code|jwt/i;
const MAX_URL = 300;

/** Mask values of token-looking query params, then clamp: a logged URL must not leak a credential. */
export function sanitizeUrl(raw: string): string {
  let out = raw;
  try {
    const u = new URL(raw);
    for (const k of [...u.searchParams.keys()]) if (SECRET_PARAM.test(k)) u.searchParams.set(k, "***");
    out = u.toString();
  } catch {
    /* not a URL (data:, blob:): fall through to clamping */
  }
  return out.length > MAX_URL ? `${out.slice(0, MAX_URL)}…` : out;
}

export type ExtractKind = "tables" | "links" | "jsonld" | "text";
const MAX_TEXT_MATCHES = 50;
const MAX_TEXT = 2_000;
const MAX_EXTRACT_ROWS = 200;
const MAX_CELL = 300;

/**
 * Page-side script for browser_extract. Returns plain JSON (read-only DOM access, no input values,
 * so password fields can never leak). `selector` scopes the search; rows are capped.
 */
export function extractExpression(kind: ExtractKind, selector?: string): string {
  if (kind === "text") {
    // innerText of every match (not just the first): one call instead of N click+snapshot round trips.
    const sel = JSON.stringify(selector || "body");
    return `(() => ({ data: [...document.querySelectorAll(${sel})].slice(0, ${MAX_TEXT_MATCHES})
      .map((el) => String(el.innerText ?? el.textContent ?? '').replace(/[ \\t]+/g, ' ').replace(/\\n{3,}/g, '\\n\\n').trim().slice(0, ${MAX_TEXT})) }))()`;
  }
  const root = selector ? `document.querySelector(${JSON.stringify(selector)})` : "document";
  const cap = `const cap = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim().slice(0, ${MAX_CELL});`;
  const bodies: Record<Exclude<ExtractKind, "text">, string> = {
    // <table>s, then ARIA grids built from divs (Google Ads, GTM and most web apps draw tables that way).
    tables: `(() => {
      const out = [...root.querySelectorAll('table')].slice(0, 10).map((t) => {
        const rows = [...t.rows].slice(0, ${MAX_EXTRACT_ROWS + 1}).map((r) => [...r.cells].map((c) => cap(c.innerText)));
        const head = t.tHead && t.tHead.rows[0] ? [...t.tHead.rows[0].cells].map((c) => cap(c.innerText)) : rows[0] || [];
        const body = t.tHead && t.tHead.rows[0] ? rows.slice(t.tHead.rows.length) : rows.slice(1);
        return { headers: head, rows: body.slice(0, ${MAX_EXTRACT_ROWS}) };
      });
      const GRID = '[role=grid],[role=treegrid],[role=table]';
      const grids = [...root.querySelectorAll(GRID)].filter((g) => g.tagName !== 'TABLE' && !g.closest('table'));
      for (const g of grids.slice(0, Math.max(0, 10 - out.length))) {
        const rows = [...g.querySelectorAll('[role=row]')].filter((r) => r.closest(GRID) === g);
        const cells = (r) => [...r.querySelectorAll('[role=gridcell],[role=cell],[role=columnheader],[role=rowheader]')]
          .filter((c) => c.closest('[role=row]') === r).map((c) => cap(c.innerText));
        const headRow = rows.find((r) => r.querySelector('[role=columnheader]'));
        const body = rows.filter((r) => r !== headRow).map(cells).filter((c) => c.length);
        out.push({ headers: headRow ? cells(headRow) : [], rows: body.slice(0, ${MAX_EXTRACT_ROWS}) });
      }
      return out;
    })()`,
    links: `[...root.querySelectorAll('a[href]')].slice(0, ${MAX_EXTRACT_ROWS}).map((a) => ({ text: cap(a.innerText || a.getAttribute('aria-label')), href: a.href }))`,
    jsonld: `[...root.querySelectorAll('script[type="application/ld+json"]')].slice(0, 20).map((s) => { try { return JSON.parse(s.textContent); } catch { return null; } }).filter(Boolean)`,
  };
  return `(() => { ${cap} const root = ${root}; if (!root) return { error: 'selector matched nothing' }; return { data: ${bodies[kind as Exclude<ExtractKind, "text">]} }; })()`;
}

export type TabRow = { id: number; title: string; url: string; current: boolean };
/** Tabs the AI may use: the one the user connected plus tabs it opened itself. Nothing else is visible. */
export type TabsApi = {
  list(): Promise<TabRow[]>;
  open(url: string): Promise<TabRow>;
  switchTo(id: number): Promise<TabRow>;
  close(id: number): Promise<void>;
};

/** Only plain web pages: never chrome://, file:, javascript:, data: ... */
export const isWebUrl = (u: unknown): u is string => {
  try {
    return typeof u === "string" && /^https?:$/.test(new URL(u).protocol);
  } catch {
    return false;
  }
};

/** Newest-last filter used by browser_get_network. */
export function filterNetwork(
  log: NetEntry[],
  o: { filter?: string; failedOnly?: boolean; type?: string; limit?: number },
): NetEntry[] {
  const needle = o.filter?.toLowerCase();
  const limit = Math.min(Math.max(Math.trunc(o.limit ?? 50), 1), 200);
  return log
    .filter((e) => !needle || e.url.toLowerCase().includes(needle))
    .filter((e) => !o.type || e.type.toLowerCase() === o.type.toLowerCase())
    .filter((e) => !o.failedOnly || e.failed !== undefined || (e.status ?? 0) >= 400)
    .slice(-limit);
}

export type HandlerDeps = {
  cdp: Cdp;
  consoleLog: () => ConsoleEntry[];
  networkLog?: () => NetEntry[];
  /** Ask the user to approve a risky action (JOLT_POLICY=ask). Default: deny, so nothing slips through. */
  approve?: (summary: string) => Promise<boolean>;
  tabs?: TabsApi;
  limits?: Partial<SnapshotLimits>;
  /** Draw the visible AI cursor on click/hover. Defaults to on. */
  showCursor?: () => boolean;
  /** The open JavaScript dialog, if any, and a subscription to dialogs opening. */
  dialog?: () => DialogInfo | undefined;
  onDialog?: (cb: (d: DialogInfo) => void) => () => void;
  /** Ref counter shared across tabs, so a ref from another tab never names an element here. */
  nextRef?: () => number;
};

type Payload = Record<string, any>;
const NAV_TIMEOUT_MS = 15_000;
const MAX_VALUE_CHECKS = 50;
const SCROLL_PAGE_FRACTION = 0.8;
const FILE_CHOOSER_TIMEOUT_MS = 5_000;
const MAX_DRAG_POINTS = 200;
const MOUSE_ACK_MS = 1_500;
const SETTLE_WINDOW_MS = 3_000;
const SETTLE_QUIET_MS = 250;
const SETTLE_MAX_MS = 1_500;
const MAX_FRAMES = 10;
/** How long a click waits for its target to stop being covered (loading overlay, re-render). */
const HIT_WAIT_MS = 1_500;
/** How long click_text keeps looking for text that is not on screen yet (menus animating in). */
const CLICK_TEXT_WAIT_MS = 1_500;
const POLL_MS = 120;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Actions after which the next read settles first (see settle()). */
const PAGE_CHANGING = [
  "browser_navigate", "browser_go_back", "browser_go_forward", "browser_click", "browser_click_text",
  "browser_click_ex", "browser_drag", "browser_type", "browser_select_option", "browser_upload_file",
  "browser_scroll", "browser_press_key",
];
const MODIFIER_BITS: Record<string, number> = { Alt: 1, Control: 2, Meta: 4, Shift: 8 };
const MOUSE_BUTTONS: Record<string, number> = { left: 1, right: 2, middle: 4 };

/** Input.dispatchMouseEvent modifiers bitmask from names like ["Shift", "Alt"]; unknown names are an error. */
export function modifierMask(names: unknown): number {
  if (names === undefined) return 0;
  if (!Array.isArray(names)) throw new Error("`modifiers` must be an array such as [\"Shift\"].");
  return names.reduce((m: number, n) => {
    const bit = MODIFIER_BITS[String(n)];
    if (!bit) throw new Error(`Unknown modifier "${n}". Use Alt, Control, Meta or Shift.`);
    return m | bit;
  }, 0);
}
const DRAG_STEPS = 8;

/** Handlers that still work (or are needed) while a JavaScript dialog freezes the page. */
const DIALOG_FREE = new Set([
  "getUrl", "getTitle", "browser_dialog", "browser_get_console_logs", "browser_get_network", "browser_tabs", "browser_approval", "browser_wait",
]);
const MAX_REFS = 50_000;

export function createHandlers({
  cdp, consoleLog, networkLog = () => [], approve = async () => false, tabs, limits, showCursor = () => true,
  dialog = () => undefined, onDialog, nextRef,
}: HandlerDeps) {
  /**
   * ref -> element. Refs are stable: an element keeps its ref across snapshots, and a ref number is
   * never given to a different element, so a ref from an older snapshot either still means the same
   * element or fails. Reset (numbers keep counting) when the document changes.
   */
  let refs = new Map<string, number>();
  let refMeta = new Map<string, { role: string; name: string }>();
  let idRef = new Map<number, string>();
  let counter = 0;
  const newRef = nextRef ?? (() => ++counter);
  const refFor = (id: number): string => {
    let r = idRef.get(id);
    if (!r) {
      r = `e${newRef()}`;
      idRef.set(id, r);
    }
    return r;
  };

  /**
   * Elements inside cross-origin iframes live in another debugger session, where node ids mean
   * something else. They get synthetic negative ids that map back to (session, node id).
   */
  let remote = new Map<number, { sid: string; id: number }>();
  let remoteKey = new Map<string, number>();
  let remoteSeq = 0;
  const synth = (sid: string, id: number): number => {
    const k = `${sid}:${id}`;
    let n = remoteKey.get(k);
    if (n === undefined) {
      n = -++remoteSeq;
      remote.set(n, { sid, id });
      remoteKey.set(k, n);
    }
    return n;
  };
  const loc = (n: number): { sid?: string; id: number } => {
    if (n >= 0) return { id: n };
    const r = remote.get(n);
    if (!r) throw new Error("That element was in a frame that is gone. Take a new snapshot.");
    return r;
  };
  function forgetRefs() {
    refs = new Map();
    refMeta = new Map();
    idRef = new Map();
    remote = new Map();
    remoteKey = new Map();
  }

  /**
   * Top-left of a cross-origin frame's viewport in top-level viewport pixels (its <iframe>'s content
   * box, through every enclosing frame). `scroll`: bring the <iframe> into view first.
   */
  async function frameOffset(sid: string | undefined, scroll = false): Promise<{ x: number; y: number }> {
    if (!sid) return { x: 0, y: 0 };
    const f = cdp.frames?.().find((s) => s.sessionId === sid);
    if (!f) throw new Error("That element was in a frame that is gone. Take a new snapshot.");
    const up = await frameOffset(f.parentSessionId, scroll);
    const { backendNodeId } = await cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: f.frameId }, f.parentSessionId);
    if (scroll) await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId }, f.parentSessionId).catch(() => undefined);
    const { model } = await cdp.send<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId }, f.parentSessionId);
    const q = model.content;
    return { x: up.x + Math.min(q[0], q[2], q[4], q[6]), y: up.y + Math.min(q[1], q[3], q[5], q[7]) };
  }

  const lim = { ...DEFAULT_LIMITS, ...limits };

  /** Fire-and-forget: the cursor must never delay or fail the real action. */
  function drawCursor(mode: CursorMode, x: number, y: number): void {
    if (!showCursor()) return;
    cdp
      .send("Runtime.evaluate", { expression: cursorExpression(mode, x, y), silent: true })
      .catch(() => undefined);
  }

  /** When the page was last acted on (click, type, scroll, navigate...); reads soon after it settle first. */
  let changedAt = 0;

  /**
   * Right after an action, single-page apps keep rendering (menus animate in, grids fill rows,
   * routes swap views), so an immediate read returns a half-built or previous view. Wait until the
   * DOM has been quiet for SETTLE_QUIET_MS (at most SETTLE_MAX_MS). Idle reads pay nothing.
   */
  async function settle(): Promise<void> {
    if (Date.now() - changedAt > SETTLE_WINDOW_MS) return;
    changedAt = 0;
    await cdp
      .send("Runtime.evaluate", { expression: settleExpression(SETTLE_QUIET_MS, SETTLE_MAX_MS), awaitPromise: true, returnByValue: true })
      .catch(() => undefined); // a page that cannot run it (navigating, blocked) is read as it is
  }

  /**
   * The root frame's tree plus the trees of same-process (same-origin) iframes, grafted under their
   * <iframe> node, so find/snapshot/click also reach panels drawn inside a frame. Out-of-process
   * (cross-origin) frames live in another debugger session and are skipped.
   */
  async function fullTree(): Promise<AXNode[]> {
    const { nodes } = await cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree");
    type FrameTree = { frame: { id: string }; childFrames?: FrameTree[] };
    const frames: string[] = [];
    try {
      const { frameTree } = await cdp.send<{ frameTree: FrameTree }>("Page.getFrameTree");
      const walk = (t: FrameTree) => {
        for (const c of t.childFrames ?? []) {
          frames.push(c.frame.id); // parents before children, so a nested frame's host is grafted first
          walk(c);
        }
      };
      walk(frameTree);
    } catch {
      return nodes;
    }
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    for (const [i, frameId] of frames.slice(0, MAX_FRAMES).entries()) {
      try {
        const { backendNodeId } = await cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId });
        const host = nodes.find((n) => n.backendDOMNodeId === backendNodeId);
        if (!host || host.childIds?.some((id) => byId.has(id))) continue; // unknown host, or content already in the tree
        const sub = (await cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", { frameId })).nodes;
        const subRoot = sub.find((n) => !n.parentId) ?? sub[0];
        if (!subRoot) continue;
        const p = `f${i}:`; // node ids are only unique within one frame's tree
        for (const n of sub) {
          n.nodeId = p + n.nodeId;
          if (n.parentId) n.parentId = p + n.parentId;
          if (n.childIds) n.childIds = n.childIds.map((c) => p + c);
          byId.set(n.nodeId, n);
        }
        subRoot.parentId = host.nodeId;
        host.childIds = [...(host.childIds ?? []), subRoot.nodeId];
        nodes.push(...sub);
      } catch {
        /* cross-origin (out-of-process) frame, or it went away: skip it */
      }
    }
    // Cross-origin frames: each has its own session; graft its tree under its <iframe> the same way.
    for (const [k, f] of (cdp.frames?.() ?? []).slice(0, MAX_FRAMES).entries()) {
      try {
        const { backendNodeId: owner } = await cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: f.frameId }, f.parentSessionId);
        const hostId = f.parentSessionId ? remoteKey.get(`${f.parentSessionId}:${owner}`) : owner;
        const host = hostId === undefined ? undefined : nodes.find((n) => n.backendDOMNodeId === hostId);
        if (!host) continue;
        const sub = (await cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", {}, f.sessionId)).nodes;
        const subRoot = sub.find((n) => !n.parentId) ?? sub[0];
        if (!subRoot) continue;
        const p = `o${k}:`;
        for (const n of sub) {
          n.nodeId = p + n.nodeId;
          if (n.parentId) n.parentId = p + n.parentId;
          if (n.childIds) n.childIds = n.childIds.map((c) => p + c);
          if (n.backendDOMNodeId !== undefined) n.backendDOMNodeId = synth(f.sessionId, n.backendDOMNodeId);
        }
        subRoot.parentId = host.nodeId;
        host.childIds = [...(host.childIds ?? []), subRoot.nodeId];
        nodes.push(...sub);
      } catch {
        /* the frame went away mid-read: skip it */
      }
    }
    return nodes;
  }

  async function snapshot(mode?: string): Promise<string> {
    await settle();
    const nodes = await fullTree();
    await redactPasswordValues(nodes);
    if (refs.size > MAX_REFS) forgetRefs(); // numbers keep counting, so no old ref is ever reused
    const built = buildSnapshot(nodes, { ...lim, interactiveOnly: mode === "interactive", refFor });
    for (const [r, id] of built.refs) refs.set(r, id);
    for (const [r, m] of built.meta) refMeta.set(r, m);
    return built.yaml;
  }

  /**
   * The accessibility tree cannot tell us an <input> is a password field, so look
   * at the DOM for every text box that currently has a value and drop passwords.
   * Bounded: at most MAX_VALUE_CHECKS lookups per snapshot; beyond that values are
   * dropped (fail closed) rather than risk leaking one.
   */
  async function redactPasswordValues(nodes: AXNode[]): Promise<void> {
    const withValue = nodes.filter(
      (n) =>
        n.backendDOMNodeId !== undefined &&
        n.value?.value !== undefined &&
        String(n.value.value) !== "" &&
        ["textbox", "searchbox", "combobox", "spinbutton"].includes(String(n.role?.value)),
    );
    await Promise.all(
      withValue.map(async (n, i) => {
        if (i >= MAX_VALUE_CHECKS) {
          n.value = undefined;
          return;
        }
        try {
          const at = loc(n.backendDOMNodeId as number);
          const { node } = await cdp.send<{ node: { attributes?: string[] } }>("DOM.describeNode", { backendNodeId: at.id }, at.sid);
          const attrs = node.attributes ?? [];
          const typeIdx = attrs.findIndex((a, k) => k % 2 === 0 && a === "type");
          if (typeIdx >= 0 && String(attrs[typeIdx + 1]).toLowerCase() === "password") {
            n.value = undefined;
          }
        } catch {
          n.value = undefined; // unknown element type: fail closed
        }
      }),
    );
  }

  function backendId(ref: string): number {
    const id = refs.get(ref);
    if (id === undefined) {
      throw new Error(
        `Unknown element ref "${ref}". Take a new snapshot and use a ref from it.`,
      );
    }
    return id;
  }

  /** Resolves a ref to a live remote object; stale refs fail with a recovery hint. */
  type Resolved = { objectId: string; backendNodeId: number; sid?: string };
  /** Runs a function on a resolved element, in the session that owns it. */
  const callOn = <T = any>(el: Resolved, params: Record<string, unknown>) =>
    cdp.send<T>("Runtime.callFunctionOn", { objectId: el.objectId, ...params }, el.sid);

  async function resolve(ref: string): Promise<Resolved> {
    const backendNodeId = backendId(ref);
    try {
      const at = loc(backendNodeId);
      const { object } = await cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: at.id }, at.sid);
      const el = { objectId: object.objectId, backendNodeId, sid: at.sid };
      // A re-rendered page can keep the old node alive but detached; treat it as gone.
      const live = await callOn<{ result?: { value?: unknown } }>(el, {
        functionDeclaration: "function(){ return this.isConnected !== false; }",
        returnByValue: true,
      })
        .then((r) => r?.result?.value !== false)
        .catch(() => true); // cannot tell: let the action itself decide
      if (!live) throw new Error("detached");
      return el;
    } catch {
      return await recover(ref);
    }
  }

  /**
   * The node behind a ref vanished (the page re-rendered it). Re-read the tree; if exactly one element
   * has the same role and name, silently retarget the ref to it. Ambiguity or absence is a hard error:
   * guessing could act on the wrong element.
   */
  async function recover(ref: string): Promise<Resolved> {
    const gone = new Error(`Element ref "${ref}" is no longer on the page. The page changed; take a new snapshot.`);
    const want = refMeta.get(ref);
    if (!want) throw gone;
    const nodes = await fullTree();
    const hits = nodes.filter(
      (n) =>
        !n.ignored &&
        n.backendDOMNodeId !== undefined &&
        String(n.role?.value) === want.role &&
        String(n.name?.value ?? "").replace(/\s+/g, " ").trim().slice(0, lim.maxTextLength) === want.name.replace(/\\(.)/g, "$1"),
    );
    if (hits.length !== 1) {
      throw new Error(
        `Element ref "${ref}" is gone and ${hits.length === 0 ? "no" : "several"} element(s) match "${want.role} ${want.name}". Take a new snapshot.`,
      );
    }
    const backendNodeId = hits[0].backendDOMNodeId as number;
    try {
      const at = loc(backendNodeId);
      const { object } = await cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: at.id }, at.sid);
      refs.set(ref, backendNodeId);
      idRef.set(backendNodeId, ref);
      return { objectId: object.objectId, backendNodeId, sid: at.sid };
    } catch {
      throw gone;
    }
  }

  /** The element's content quad in top-level viewport pixels (scrolled into view first). */
  async function box(backendNodeId: number): Promise<number[]> {
    const { sid, id } = loc(backendNodeId);
    const off = await frameOffset(sid, true);
    await cdp
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId: id }, sid)
      .catch(() => undefined); // best effort; getBoxModel below decides visibility
    let quad: number[];
    try {
      const { model } = await cdp.send<{ model: { content: number[] } }>("DOM.getBoxModel", { backendNodeId: id }, sid);
      quad = model.content;
    } catch {
      throw new Error("Element is not visible or has no layout box; it cannot be clicked.");
    }
    return quad.map((v, i) => v + (i % 2 === 0 ? off.x : off.y));
  }

  async function center(backendNodeId: number): Promise<{ x: number; y: number }> {
    const quad = await box(backendNodeId);
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    return {
      x: xs.reduce((a, b) => a + b, 0) / 4,
      y: ys.reduce((a, b) => a + b, 0) / 4,
    };
  }

  /** {ref} = element centre; {ref,x,y} = offset from its top-left; {x,y} = viewport CSS pixels. */
  async function dragPoint(p: { ref?: string; x?: number; y?: number }): Promise<{ x: number; y: number }> {
    if (p.ref === undefined) {
      if (typeof p.x !== "number" || typeof p.y !== "number") throw new Error("Each drag point needs `ref` or both `x` and `y`.");
      return { x: p.x, y: p.y };
    }
    const { backendNodeId } = await resolve(p.ref);
    if (typeof p.x !== "number" || typeof p.y !== "number") return center(backendNodeId);
    const quad = await box(backendNodeId);
    return { x: Math.min(quad[0], quad[2], quad[4], quad[6]) + p.x, y: Math.min(quad[1], quad[3], quad[5], quad[7]) + p.y };
  }

  /**
   * Chrome can hold the reply to a mouse event (seen on custom comboboxes: ~5 s per click), which
   * also delays the matching release and turns a click into a long press. Wait at most
   * MOUSE_ACK_MS for the reply; the event is already queued in order either way.
   */
  async function mouse(type: string, x: number, y: number, extra: Payload = {}) {
    const sent = cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "none", ...extra });
    sent.catch(() => undefined); // a late failure must not become an unhandled rejection
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<"slow">((r) => {
      timer = setTimeout(() => r("slow"), MOUSE_ACK_MS);
    });
    try {
      await Promise.race([sent, slow]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Where to click a ref: its centre, once nothing else sits on top of it there. While the page
   * re-renders (layout shift) or a loading overlay covers it, a blind click lands on the wrong
   * element or on nothing and still "succeeds"; re-measure and re-check for up to HIT_WAIT_MS,
   * then fail loudly instead.
   */
  async function clickPoint(ref: string): Promise<{ x: number; y: number }> {
    const el = await resolve(ref);
    const end = Date.now() + HIT_WAIT_MS;
    for (;;) {
      const p = await center(el.backendNodeId);
      // Inside a cross-origin frame the hit test runs in the frame, in the frame's own pixels.
      const off = el.sid ? await frameOffset(el.sid).catch(() => undefined) : { x: 0, y: 0 };
      const r = off
        ? await callOn<{ result?: { value?: unknown } }>(el, {
            returnByValue: true,
            arguments: [{ value: p.x - off.x }, { value: p.y - off.y }, { value: el.sid !== undefined }],
            functionDeclaration: HIT_TEST,
          }).catch(() => undefined)
        : undefined;
      const cover = typeof r?.result?.value === "string" ? r.result.value : ""; // "" = clear, or cannot tell
      if (!cover) return p;
      if (Date.now() >= end) {
        throw new Error(
          `The element is covered by ${cover} at its centre (the page may still be loading, or a dialog or overlay is on top). Wait for the page or close the overlay, then take a new snapshot.`,
        );
      }
      await sleep(POLL_MS);
    }
  }

  async function pressAt(x: number, y: number, button: string, double: boolean, mask: number) {
    drawCursor("click", x, y);
    await mouse("mouseMoved", x, y, { modifiers: mask });
    for (let n = 1; n <= (double ? 2 : 1); n++) {
      await mouse("mousePressed", x, y, { button, buttons: MOUSE_BUTTONS[button], clickCount: n, modifiers: mask });
      await mouse("mouseReleased", x, y, { button, buttons: 0, clickCount: n, modifiers: mask });
    }
  }

  /** Screenshot pixels per CSS pixel of the last screenshot, so browser_click_at can map back. */
  let shotScale: number | undefined;

  async function clickAt(x: number, y: number) {
    drawCursor("click", x, y);
    await mouse("mouseMoved", x, y);
    await mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
    await mouse("mouseReleased", x, y, { button: "left", clickCount: 1 });
  }

  /**
   * `sameDocUrl`: the only URL whose same-document event may end the wait (history navigation).
   * Without it, any same-document event counts, but only when the navigation stays in the document.
   */
  async function navigateAndWait(start: () => Promise<unknown>, sameDocUrl?: string): Promise<void> {
    forgetRefs(); // refs from the old document are stale after navigation
    // Register the listeners BEFORE starting navigation so a fast load is not missed.
    const loaded = cdp.once("Page.loadEventFired", NAV_TIMEOUT_MS).catch(() => "timeout");
    const sameDoc = cdp
      .once("Page.navigatedWithinDocument", NAV_TIMEOUT_MS, sameDocUrl ? (p) => p?.url === sameDocUrl : undefined)
      .catch(() => "timeout");
    const result = (await start()) as { errorText?: string; loaderId?: string } | undefined;
    if (result?.errorText) {
      throw new Error(`Navigation failed: ${result.errorText}`);
    }
    // A new document (Page.navigate returns a loaderId) must reach ITS load event: SPAs such as
    // Google Ads call pushState on the old page all the time, and ending the wait on that let the
    // next read (wait_for, snapshot) see the previous page. Same-document navigations (hash,
    // pushState, SPA back/forward) never fire "load", so for those either event ends the wait.
    // After NAV_TIMEOUT_MS we continue anyway (the page may still be loading).
    await (result?.loaderId ? loaded : Promise.race([loaded, sameDoc]));
  }

  async function pressKeyName(name: string) {
    const chord = resolveChord(name);
    type K = { key: string; code: string; windowsVirtualKeyCode: number; text?: string };
    const dispatch = (type: string, k: K, modifiers: number) =>
      cdp.send("Input.dispatchKeyEvent", {
        type,
        key: k.key,
        code: k.code,
        windowsVirtualKeyCode: k.windowsVirtualKeyCode,
        modifiers,
        ...(type === "keyDown" && k.text ? { text: k.text } : {}),
      });
    const bitFor = (key: string): number => ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 })[key as "Alt"] ?? 0;
    let held = 0;
    try {
      for (const m of chord.mods) {
        held |= bitFor(m.key);
        await dispatch("rawKeyDown", m, held);
      }
      const k = chord.key;
      await dispatch(k.text ? "keyDown" : "rawKeyDown", k, chord.modifiers);
      await dispatch("keyUp", k, chord.modifiers);
    } finally {
      // Always release held modifiers, even if the key event itself failed.
      for (const m of [...chord.mods].reverse()) {
        await dispatch("keyUp", m, held).catch(() => undefined);
        held &= ~bitFor(m.key);
      }
    }
  }

  const handlers: Record<string, (p: Payload) => Promise<unknown>> = {
    getUrl: async () => (await cdp.tab()).url,
    getTitle: async () => (await cdp.tab()).title,
    browser_snapshot: async () => snapshot(),
    browser_snapshot_bundle: async ({ mode }) => {
      const [{ url, title }, yaml] = await Promise.all([cdp.tab(), snapshot(mode)]);
      return { url, title, snapshot: yaml };
    },

    browser_navigate: async ({ url }) => {
      if (typeof url !== "string" || !(/^https?:\/\//i.test(url) || /^data:/i.test(url) || url === "about:blank")) {
        throw new Error('Navigation needs an http(s) URL such as "https://example.com" (or data:/about:blank).');
      }
      await navigateAndWait(() => cdp.send("Page.navigate", { url }));
    },
    browser_go_back: async () => history(-1),
    browser_go_forward: async () => history(1),

    browser_click: async ({ ref }) => {
      const { x, y } = await clickPoint(ref);
      await clickAt(x, y);
    },
    // Click a visible element by its text: reaches options of custom dropdowns that the
    // accessibility snapshot does not show (portals, popups), items with no ref yet, and
    // same-origin iframes.
    browser_click_text: async ({ text, exact, nth }) => {
      if (typeof text !== "string" || text.trim() === "") throw new Error("`text` must be a non-empty string.");
      const index = Math.max(0, Math.floor(Number(nth) || 0));
      type Hit = { x?: number; y?: number; count: number; blocked?: number };
      // A menu opened by the previous action may still be animating in: keep looking briefly.
      const end = Date.now() + CLICK_TEXT_WAIT_MS;
      let hit: Hit | undefined;
      const find = (n: number, sid?: string) =>
        cdp
          .send<{ result?: { value?: Hit } }>("Runtime.evaluate", { expression: findTextExpression(text, exact === true, n), returnByValue: true }, sid)
          .then((r) => r.result?.value);
      // The page first, then each cross-origin frame; `nth` counts across all of them in that order.
      const search = async (): Promise<Hit | undefined> => {
        const top = await find(index);
        if (!top || top.x !== undefined) return top;
        const frames = cdp.frames?.() ?? [];
        let total = top.count;
        for (const f of frames) {
          if (index - total < 0) break;
          const v = await find(index - total, f.sessionId).catch(() => undefined);
          if (!v) continue;
          if (v.x !== undefined && v.y !== undefined) {
            const off = await frameOffset(f.sessionId, true);
            return { x: v.x + off.x, y: v.y + off.y, count: total + v.count };
          }
          total += v.count;
        }
        return { count: total, blocked: frames.length ? 0 : top.blocked };
      };
      for (;;) {
        hit = await search();
        if ((hit && hit.x !== undefined && hit.y !== undefined) || Date.now() >= end) break;
        await sleep(POLL_MS);
      }
      if (!hit || hit.x === undefined || hit.y === undefined) {
        const frames = hit?.blocked
          ? ` The page has ${hit.blocked} cross-origin frame(s) Jolt cannot search inside; the element may be in one.`
          : "";
        throw new Error(
          hit && hit.count > 0
            ? `Found ${hit.count} visible match(es) for "${text}" but not index ${index}.`
            : `No visible element with text "${text}". Open the menu first, or take a screenshot to check the wording.${frames}`,
        );
      }
      await clickAt(hit.x, hit.y);
      return { matches: hit.count };
    },
    // Right/middle click, double click and modifier-held clicks (context menus, Shift/Alt/Ctrl gestures).
    browser_click_ex: async ({ ref, button = "left", double = false, modifiers }) => {
      if (!(button in MOUSE_BUTTONS)) throw new Error('`button` must be "left", "right" or "middle".');
      const mask = modifierMask(modifiers);
      const { x, y } = await clickPoint(ref);
      await pressAt(x, y, button, double === true, mask);
    },
    // Click a point seen in the last screenshot: the way in when neither a ref nor text reaches it.
    browser_click_at: async ({ x, y, button = "left", double = false, modifiers }) => {
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) throw new Error("`x` and `y` must be non-negative numbers.");
      if (!(button in MOUSE_BUTTONS)) throw new Error('`button` must be "left", "right" or "middle".');
      const f = shotScale ?? 1; // screenshot pixels per CSS pixel
      const cx = x / f;
      const cy = y / f;
      await pressAt(cx, cy, button, double === true, modifierMask(modifiers));
      return { x: Math.round(cx), y: Math.round(cy) };
    },
    browser_dialog: async ({ accept, promptText }) => {
      const d = dialog();
      if (!d) throw new Error("No dialog is open.");
      await cdp.send(
        "Page.handleJavaScriptDialog",
        { accept: accept === true, ...(typeof promptText === "string" ? { promptText: promptText.slice(0, 2000) } : {}) },
        d.sessionId,
      );
      return d;
    },
    browser_get_response: async ({ requestId }) => {
      const e = networkLog().find((n) => n.id === String(requestId));
      if (!e) throw new Error(`No request "${String(requestId)}" in the log. List requests with browser_get_network first.`);
      if (SENSITIVE_URL.test(e.url)) throw new Error("Bodies of sign-in, token and session requests are not returned: they can hold credentials.");
      let r: { body: string; base64Encoded: boolean };
      try {
        r = await cdp.send("Network.getResponseBody", { requestId: e.id });
      } catch {
        throw new Error("Chrome no longer has that body (the page navigated, or the response had none).");
      }
      if (r.base64Encoded) return { url: e.url, binary: true, bytes: Math.floor((r.body.length * 3) / 4) };
      return { url: e.url, body: r.body.slice(0, MAX_BODY), truncated: r.body.length > MAX_BODY };
    },
    browser_hover: async ({ ref }) => {
      const { backendNodeId } = await resolve(ref);
      const { x, y } = await center(backendNodeId);
      drawCursor("move", x, y);
      await mouse("mouseMoved", x, y);
    },
    browser_drag: async ({ points, modifiers }) => {
      const mask = modifierMask(modifiers);
      if (!Array.isArray(points) || points.length < 2 || points.length > MAX_DRAG_POINTS) {
        throw new Error(`\`points\` needs 2 to ${MAX_DRAG_POINTS} entries (start, optional waypoints, end).`);
      }
      const path: { x: number; y: number }[] = [];
      for (const p of points) path.push(await dragPoint(p ?? {}));
      const start = path[0];
      drawCursor("click", start.x, start.y);
      await mouse("mouseMoved", start.x, start.y);
      await mouse("mousePressed", start.x, start.y, { button: "left", buttons: 1, clickCount: 1, modifiers: mask });
      let last = start;
      try {
        for (const to of path.slice(1)) {
          // Interpolate: canvas tools, sliders and sortable lists need intermediate moves, not a jump.
          for (let i = 1; i <= DRAG_STEPS; i++) {
            const x = last.x + ((to.x - last.x) * i) / DRAG_STEPS;
            const y = last.y + ((to.y - last.y) * i) / DRAG_STEPS;
            await mouse("mouseMoved", x, y, { button: "left", buttons: 1, modifiers: mask });
          }
          last = to;
        }
      } finally {
        // Always release, or the page is left thinking the button is still down.
        await mouse("mouseReleased", last.x, last.y, { button: "left", buttons: 0, clickCount: 1, modifiers: mask });
      }
      drawCursor("move", last.x, last.y);
    },
    browser_type: async ({ ref, text, submit }) => {
      const el = await resolve(ref);
      const { backendNodeId } = el;
      try {
        await cdp.send("DOM.focus", { backendNodeId: loc(backendNodeId).id }, el.sid);
      } catch {
        // Some modal inputs reject DOM.focus: focus from script, else click the field.
        const r = await callOn<{ result?: { value?: unknown } }>(el, {
          returnByValue: true,
          functionDeclaration: "function(){ if (this.focus) this.focus(); return document.activeElement === this; }",
        }).catch(() => undefined);
        if (r?.result?.value !== true) {
          const { x, y } = await center(backendNodeId);
          await clickAt(x, y);
        }
      }
      // Replace existing content: select it, then insertText overwrites the selection.
      await callOn(el, {
        functionDeclaration: `function(){ if (typeof this.select === 'function') this.select();
          else if (this.isContentEditable) { const s = getSelection(); s.selectAllChildren(this); } }`,
      });
      // insertText("") does not delete a selection; use Delete so empty text clears the field.
      if (text === undefined || text === null || text === "") await pressKeyName("Delete");
      else await cdp.send("Input.insertText", { text: String(text) });
      if (submit) await pressKeyName("Enter");
    },
    browser_select_option: async ({ ref, values }) => {
      if (!Array.isArray(values)) throw new Error("`values` must be an array of strings.");
      const el = await resolve(ref);
      const res = await callOn<{ result: { value?: { ok: boolean; missing?: string[] } } }>(
        el,
        {
          returnByValue: true,
          arguments: [{ value: values }],
          functionDeclaration: `function(vals){
            if (this.tagName !== 'SELECT') return { ok:false, missing: vals };
            const missing = [];
            const opts = Array.from(this.options);
            for (const o of opts) o.selected = false;
            for (const v of vals) {
              const o = opts.find(o => o.value === v) || opts.find(o => o.label === v || o.text === v);
              if (o) o.selected = true; else missing.push(v);
            }
            this.dispatchEvent(new Event('input', { bubbles: true }));
            this.dispatchEvent(new Event('change', { bubbles: true }));
            return { ok: missing.length === 0, missing };
          }`,
        },
      );
      const out = res.result.value;
      if (!out?.ok) {
        throw new Error(
          `Could not select ${JSON.stringify(out?.missing ?? values)}: not a <select> or no matching option.`,
        );
      }
    },
    browser_upload_file: async ({ ref, paths }) => {
      if (!Array.isArray(paths) || paths.length === 0 || paths.some((p) => typeof p !== "string")) {
        throw new Error("`paths` must be a non-empty array of absolute file paths.");
      }
      const el = await resolve(ref);
      const { backendNodeId, sid } = el;
      const isFileInput = await callOn<{ result: { value?: boolean } }>(el, {
        returnByValue: true,
        functionDeclaration: `function(){ return this.tagName === 'INPUT' && this.type === 'file'; }`,
      });
      if (isFileInput.result.value) {
        await cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: loc(backendNodeId).id }, sid);
        return;
      }
      // Not an <input type=file> (usually an "Upload" button): catch the chooser its click opens
      // and feed the files to the input behind it, so no native dialog ever appears. In a
      // cross-origin frame the chooser opens in the frame's own session.
      const opened = cdp.once("Page.fileChooserOpened", FILE_CHOOSER_TIMEOUT_MS, undefined, sid);
      opened.catch(() => undefined); // avoid an unhandled rejection if the click itself throws first
      await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true }, sid);
      try {
        const { x, y } = await center(backendNodeId);
        drawCursor("click", x, y);
        await mouse("mouseMoved", x, y);
        await mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
        await mouse("mouseReleased", x, y, { button: "left", clickCount: 1 });
        const chooser = (await opened.catch(() => undefined)) as { backendNodeId?: number } | undefined;
        if (chooser?.backendNodeId === undefined) {
          throw new Error(
            "Clicking that element did not open a file chooser. Pass the file input itself, or the button that opens it.",
          );
        }
        await cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: chooser.backendNodeId }, sid);
      } finally {
        await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }, sid).catch(() => undefined);
      }
    },
    browser_scroll: async ({ ref, direction, pixels }) => {
      if (ref && !direction) {
        await box((await resolve(ref)).backendNodeId); // scrolls the element (and its frame) into view
        return;
      }
      if (!["up", "down", "left", "right"].includes(direction)) {
        throw new Error("Scroll needs a `direction` (up, down, left, right) or an element `ref`.");
      }
      const { cssVisualViewport: vp } = await cdp.send<{
        cssVisualViewport: { clientWidth: number; clientHeight: number };
      }>("Page.getLayoutMetrics");
      // Wheel at the target (or viewport centre) so inner scroll containers, e.g. feeds, scroll too.
      const at = ref
        ? await center((await resolve(ref)).backendNodeId)
        : { x: vp.clientWidth / 2, y: vp.clientHeight / 2 };
      const horizontal = direction === "left" || direction === "right";
      const page = horizontal ? vp.clientWidth : vp.clientHeight;
      const amount = Math.round(pixels ?? page * SCROLL_PAGE_FRACTION);
      const sign = direction === "up" || direction === "left" ? -1 : 1;
      await mouse("mouseWheel", at.x, at.y, {
        deltaX: horizontal ? sign * amount : 0,
        deltaY: horizontal ? 0 : sign * amount,
      });
    },
    browser_press_key: async ({ key }) => pressKeyName(String(key)),
    browser_wait: async ({ time }) => {
      const ms = Math.max(0, Math.min(Number(time) || 0, 300)) * 1000;
      await new Promise((r) => setTimeout(r, ms));
    },
    browser_wait_for: async ({ text, textGone, timeoutMs }) => {
      const limit = Math.max(100, Math.min(Number(timeoutMs) || 10_000, 60_000));
      const expr = `new Promise((resolve, reject) => {
        const wantText = ${JSON.stringify(text ?? null)};
        const goneText = ${JSON.stringify(textGone ?? null)};
        const met = () => {
          const t = document.body ? document.body.innerText : '';
          return (wantText === null || t.includes(wantText)) && (goneText === null || !t.includes(goneText));
        };
        if (met()) return resolve(true);
        const done = (fn) => { obs.disconnect(); clearTimeout(timer); fn(); };
        const obs = new MutationObserver(() => { if (met()) done(() => resolve(true)); });
        obs.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
        const timer = setTimeout(() => done(() => reject(new Error('timed out'))), ${limit});
      })`;
      const res = await cdp.send<{ exceptionDetails?: unknown }>("Runtime.evaluate", {
        expression: expr,
        awaitPromise: true,
        returnByValue: true,
      });
      if (res.exceptionDetails) {
        const d = res.exceptionDetails as { exception?: { description?: string }; text?: string };
        const detail = String(d.exception?.description ?? d.text ?? "");
        // Our own timer rejects with "timed out"; anything else means the page changed under us.
        if (/timed out/i.test(detail)) throw new Error("timed out");
        throw new Error(
          `The page changed while waiting (${detail.split("\n")[0] || "evaluation failed"}). Take a new snapshot and retry.`,
        );
      }
    },
    browser_screenshot: async ({ maxWidth }) => {
      const limit = Number(maxWidth);
      // Wait for a fresh frame first (a just-scrolled or background tab can hand back a stale one),
      // and read where the viewport is: a clip is in page coordinates, so it must include the scroll.
      const m = await cdp
        .send<{ result?: { value?: { w: number; h: number; dpr: number; x: number; y: number } } }>("Runtime.evaluate", {
          expression: VIEWPORT_AFTER_FRAME,
          awaitPromise: true,
          returnByValue: true,
        })
        .catch(() => undefined);
      const v = m?.result?.value;
      if (v && Number.isFinite(limit) && limit > 0 && v.w > 0 && v.h > 0 && v.w * v.dpr > limit) {
        const scale = limit / (v.w * v.dpr);
        const { data } = await cdp.send<{ data: string }>("Page.captureScreenshot", {
          format: "png",
          clip: { x: v.x, y: v.y, width: v.w, height: v.h, scale },
        });
        shotScale = scale * v.dpr;
        return data;
      }
      const { data } = await cdp.send<{ data: string }>("Page.captureScreenshot", { format: "png" });
      shotScale = v?.dpr ?? 1;
      return data;
    },
    browser_get_console_logs: async () => consoleLog(),
    browser_extract: async (p: Payload) => {
      const kind = p.kind as ExtractKind;
      if (!["tables", "links", "jsonld", "text"].includes(kind)) throw new Error(`Unknown extract kind "${String(p.kind)}"`);
      const selector = typeof p.selector === "string" && p.selector ? p.selector.slice(0, 200) : undefined;
      await settle();
      const res = await cdp.send<{ result?: { value?: { data?: unknown; error?: string } }; exceptionDetails?: unknown }>(
        "Runtime.evaluate",
        { expression: extractExpression(kind, selector), returnByValue: true },
      );
      const value = res.result?.value;
      if (res.exceptionDetails || !value) throw new Error("Could not read the page (invalid selector or blocked page).");
      if (value.error) throw new Error(value.error);
      return value.data;
    },
    browser_save_pdf: async () => {
      const { data } = await cdp.send<{ data: string }>("Page.printToPDF", { printBackground: true });
      return data;
    },
    browser_tabs: async (p: Payload) => {
      if (!tabs) throw new Error("Tab control is not available.");
      const id = Number.isInteger(p.tabId) ? (p.tabId as number) : undefined;
      switch (p.op) {
        case "list":
          return tabs.list();
        case "open":
          if (!isWebUrl(p.url)) throw new Error("open needs an http(s) URL.");
          return tabs.open(p.url);
        case "switch":
          if (id === undefined) throw new Error("switch needs a tabId.");
          return tabs.switchTo(id);
        case "close":
          if (id === undefined) throw new Error("close needs a tabId.");
          await tabs.close(id);
          return { closed: id };
        default:
          throw new Error(`Unknown tabs op "${String(p.op)}"`);
      }
    },
    browser_approval: async (p: Payload) => {
      const summary = typeof p.summary === "string" ? p.summary.slice(0, 200) : "";
      return { approved: summary !== "" && (await approve(summary)) === true };
    },
    browser_get_network: async (p: Payload) =>
      filterNetwork(networkLog(), {
        filter: typeof p.filter === "string" ? p.filter : undefined,
        type: typeof p.type === "string" ? p.type : undefined,
        failedOnly: p.failedOnly === true,
        limit: typeof p.limit === "number" ? p.limit : undefined,
      }),
  };

  async function history(delta: -1 | 1) {
    const h = await cdp.send<{ currentIndex: number; entries: { id: number; url?: string }[] }>(
      "Page.getNavigationHistory",
    );
    const target = h.entries[h.currentIndex + delta];
    if (!target) {
      throw new Error(delta < 0 ? "No previous page in history." : "No next page in history.");
    }
    // Only the event that lands on the target entry ends a same-document wait, not a stray pushState.
    await navigateAndWait(() => cdp.send("Page.navigateToHistoryEntry", { entryId: target.id }), target.url);
  }

  for (const name of PAGE_CHANGING) {
    const run = handlers[name];
    handlers[name] = async (p) => {
      try {
        return await run(p);
      } finally {
        changedAt = Date.now(); // even a failed action may have changed the page
      }
    };
  }

  // A JavaScript dialog freezes the page: every CDP call on it hangs until the dialog is answered.
  // Fail fast with what is open, and abort calls already in flight when one opens.
  for (const name of Object.keys(handlers)) {
    if (DIALOG_FREE.has(name)) continue;
    const run = handlers[name];
    handlers[name] = async (p) => {
      const open = dialog();
      if (open) throw dialogError(open);
      if (!onDialog) return run(p);
      let off = () => {};
      const opened = new Promise<never>((_, reject) => {
        off = onDialog((d) => reject(dialogError(d)));
      });
      opened.catch(() => undefined);
      try {
        return await Promise.race([run(p), opened]);
      } finally {
        off();
      }
    };
  }

  return handlers;
}

/** Page script: the visible viewport (CSS px, page coordinates) once a new frame has been drawn. */
export const VIEWPORT_AFTER_FRAME = `new Promise((resolve) => {
  const done = () => {
    const vv = window.visualViewport;
    resolve({
      w: vv ? vv.width : innerWidth, h: vv ? vv.height : innerHeight, dpr: devicePixelRatio || 1,
      x: vv ? vv.pageLeft : scrollX, y: vv ? vv.pageTop : scrollY,
    });
  };
  requestAnimationFrame(() => requestAnimationFrame(done));
  setTimeout(done, 300); // hidden tabs never run animation frames
})`;

/** Page script: resolves once the DOM has had no mutations for `quietMs`, or after `maxMs`. */
export function settleExpression(quietMs: number, maxMs: number): string {
  return `new Promise((resolve) => {
    let quiet;
    const finish = () => { obs.disconnect(); clearTimeout(quiet); clearTimeout(cap); resolve(true); };
    const obs = new MutationObserver(() => { clearTimeout(quiet); quiet = setTimeout(finish, ${quietMs}); });
    obs.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true });
    quiet = setTimeout(finish, ${quietMs});
    const cap = setTimeout(finish, ${maxMs});
  })`;
}

/**
 * Runs on the click target with the viewport point (x, y): "" when a click there reaches the
 * element (itself, a child, an ancestor or its label, across shadow roots), otherwise a short
 * description of what is on top. `local`: (x, y) are in the frame's own pixels (cross-origin frame,
 * own session). Inside a same-process frame the point is top-level, so it cannot tell and returns "".
 */
export const HIT_TEST = `function(x, y, local) {
  const doc = this.ownerDocument;
  if (!doc || doc.defaultView !== (local ? window : window.top)) return '';
  const root = this.getRootNode && this.getRootNode().elementFromPoint ? this.getRootNode() : doc;
  const hit = root.elementFromPoint(x, y);
  // Composed containment: a web component's host "covers" the button inside its shadow root.
  const up = (n) => n.parentNode || n.host || null;
  const within = (a, b) => { for (let n = b; n; n = up(n)) if (n === a) return true; return false; };
  if (!hit || within(this, hit) || within(hit, this)) return '';
  const label = hit.closest && hit.closest('label');
  if (label && (label.control === this || label.contains(this))) return '';
  if (this.labels && Array.from(this.labels).some((l) => l.contains(hit))) return '';
  const id = hit.id ? '#' + hit.id : '';
  const cls = typeof hit.className === 'string' && hit.className.trim() ? '.' + hit.className.trim().split(/\\s+/).slice(0, 2).join('.') : '';
  const text = (hit.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 40);
  return '<' + hit.tagName.toLowerCase() + id + cls + '>' + (text ? ' "' + text + '"' : '');
}`;

/**
 * Page script that finds the nth visible element whose text matches `text` and returns its centre
 * in top-level viewport pixels. Searches the page and its same-origin iframes (`blocked` counts the
 * cross-origin ones it cannot read). Innermost matches win; interactive roles (option, menuitem,
 * button, link, tab, label) rank first.
 */
export function findTextExpression(text: string, exact: boolean, nth: number): string {
  return `(() => {
    const want = ${JSON.stringify(text.replace(/\s+/g, " ").trim().toLowerCase())};
    const exact = ${exact ? "true" : "false"};
    const norm = (s) => (s || '').replace(/\\s+/g, ' ').trim().toLowerCase();
    const label = (el) => norm(el.innerText || el.textContent || el.getAttribute('aria-label'));
    const matches = (el) => { const t = label(el); return exact ? t === want : t === want || t.includes(want); };
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width < 1 || r.height < 1) return false;
      const cs = el.ownerDocument.defaultView.getComputedStyle(el);
      return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0;
    };
    const docs = [];
    let blocked = 0;
    const collect = (doc, depth) => {
      docs.push(doc);
      if (depth >= 3) return;
      for (const f of doc.querySelectorAll('iframe,frame')) {
        let d = null;
        try { d = f.contentDocument; } catch (e) { d = null; }
        if (d && d.body) { if (visible(f)) collect(d, depth + 1); } else blocked++;
      }
    };
    collect(document, 0);
    // Elements of a tree including open shadow roots (web-component buttons live there).
    const deep = (root, out) => {
      for (const el of root.querySelectorAll('*')) { out.push(el); if (el.shadowRoot) deep(el.shadowRoot, out); }
      return out;
    };
    const up = (n) => n.parentNode || n.host || null;
    const within = (a, b) => { for (let n = b; n; n = up(n)) if (n === a) return true; return false; };
    const closest = (el, sel) => { for (let n = el; n && n.nodeType === 1; n = up(n)) if (n.matches(sel)) return n; return null; };
    const pref = '[role=option],[role=menuitem],[role=menuitemradio],[role=menuitemcheckbox],[role=tab],[role=button],button,a,label,li';
    const els = docs.flatMap((d) => d.body ? deep(d.body, []) : []);
    const all = els.filter((el) => matches(el) && visible(el));
    let inner = all.filter((el) => !all.some((o) => o !== el && within(el, o)));
    // An open dialog sits on top: prefer its matches over look-alikes on the page behind it.
    const modals = els.filter((el) => el.matches('dialog[open],[aria-modal="true"],[role=dialog],[role=alertdialog]') && visible(el));
    const modal = modals[modals.length - 1];
    if (modal) { const inside = inner.filter((el) => within(modal, el)); if (inside.length) inner = inside; }
    const ranked = inner
      .map((el) => ({ el, score: (closest(el, pref) ? 0 : 1) + (label(el) === want ? 0 : 2) }))
      .sort((a, b) => a.score - b.score);
    const pick = ranked[${Math.max(0, Math.floor(nth))}];
    if (!pick) return { count: ranked.length, blocked };
    const target = closest(pick.el, pref) || pick.el;
    target.scrollIntoView({ block: 'center', inline: 'center' });
    const r = target.getBoundingClientRect();
    let x = r.left + r.width / 2, y = r.top + r.height / 2;
    // Inside an iframe: add each frame's offset to reach top-level viewport coordinates.
    for (let w = target.ownerDocument.defaultView; w && w.frameElement; w = w.parent) {
      const fr = w.frameElement.getBoundingClientRect();
      x += fr.left + w.frameElement.clientLeft;
      y += fr.top + w.frameElement.clientTop;
    }
    return { x, y, count: ranked.length, blocked };
  })()`;
}

export const CAPABILITIES = [
  "snapshotBundle", "waitFor", "scroll", "snapshotMode", "upload", "network", "extract", "pdf", "approval", "tabs", "drag",
  "pointer", "clickText", "screenshotScale", "frames", "dialog", "clickAt", "netBodies", "extractText",
] as const;
