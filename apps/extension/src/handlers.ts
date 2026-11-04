import { type AXNode, DEFAULT_LIMITS, type SnapshotLimits, buildSnapshot } from "./aria";
import { type CursorMode, cursorExpression } from "./cursor";
import { resolveChord } from "./keys";

/** The only browser surface the handlers need; implemented over chrome.debugger / chrome.tabs. */
export interface Cdp {
  send<T = any>(method: string, params?: Record<string, unknown>): Promise<T>;
  /** Resolves with the next event named any of `methods`, or rejects after timeoutMs. */
  once(methods: string | string[], timeoutMs: number): Promise<unknown>;
  tab(): Promise<{ url: string; title: string }>;
}

export type ConsoleEntry = { type: string; text: string; timestamp: number };

/** One page request, as seen by the Network domain. No headers or bodies: those can hold secrets. */
export type NetEntry = {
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

export type ExtractKind = "tables" | "links" | "jsonld";
const MAX_EXTRACT_ROWS = 200;
const MAX_CELL = 300;

/**
 * Page-side script for browser_extract. Returns plain JSON (read-only DOM access, no input values,
 * so password fields can never leak). `selector` scopes the search; rows are capped.
 */
export function extractExpression(kind: ExtractKind, selector?: string): string {
  const root = selector ? `document.querySelector(${JSON.stringify(selector)})` : "document";
  const cap = `const cap = (s) => String(s ?? '').replace(/\\s+/g, ' ').trim().slice(0, ${MAX_CELL});`;
  const bodies: Record<ExtractKind, string> = {
    tables: `[...root.querySelectorAll('table')].slice(0, 10).map((t) => {
      const rows = [...t.rows].slice(0, ${MAX_EXTRACT_ROWS + 1}).map((r) => [...r.cells].map((c) => cap(c.innerText)));
      const head = t.tHead && t.tHead.rows[0] ? [...t.tHead.rows[0].cells].map((c) => cap(c.innerText)) : rows[0] || [];
      const body = t.tHead && t.tHead.rows[0] ? rows.slice(t.tHead.rows.length) : rows.slice(1);
      return { headers: head, rows: body.slice(0, ${MAX_EXTRACT_ROWS}) };
    })`,
    links: `[...root.querySelectorAll('a[href]')].slice(0, ${MAX_EXTRACT_ROWS}).map((a) => ({ text: cap(a.innerText || a.getAttribute('aria-label')), href: a.href }))`,
    jsonld: `[...root.querySelectorAll('script[type="application/ld+json"]')].slice(0, 20).map((s) => { try { return JSON.parse(s.textContent); } catch { return null; } }).filter(Boolean)`,
  };
  return `(() => { ${cap} const root = ${root}; if (!root) return { error: 'selector matched nothing' }; return { data: ${bodies[kind]} }; })()`;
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
};

type Payload = Record<string, any>;
const NAV_TIMEOUT_MS = 15_000;
const MAX_VALUE_CHECKS = 50;
const SCROLL_PAGE_FRACTION = 0.8;
const FILE_CHOOSER_TIMEOUT_MS = 5_000;

export function createHandlers({ cdp, consoleLog, networkLog = () => [], approve = async () => false, tabs, limits, showCursor = () => true }: HandlerDeps) {
  let refs = new Map<string, number>();
  let refMeta = new Map<string, { role: string; name: string }>();

  const lim = { ...DEFAULT_LIMITS, ...limits };

  /** Fire-and-forget: the cursor must never delay or fail the real action. */
  function drawCursor(mode: CursorMode, x: number, y: number): void {
    if (!showCursor()) return;
    cdp
      .send("Runtime.evaluate", { expression: cursorExpression(mode, x, y), silent: true })
      .catch(() => undefined);
  }

  async function snapshot(mode?: string): Promise<string> {
    const { nodes } = await cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree");
    await redactPasswordValues(nodes);
    const built = buildSnapshot(nodes, { ...lim, interactiveOnly: mode === "interactive" });
    refs = built.refs;
    refMeta = built.meta;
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
          const { node } = await cdp.send<{ node: { attributes?: string[] } }>("DOM.describeNode", {
            backendNodeId: n.backendDOMNodeId,
          });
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
  async function resolve(ref: string): Promise<{ objectId: string; backendNodeId: number }> {
    const backendNodeId = backendId(ref);
    try {
      const { object } = await cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", {
        backendNodeId,
      });
      return { objectId: object.objectId, backendNodeId };
    } catch {
      return await recover(ref);
    }
  }

  /**
   * The node behind a ref vanished (the page re-rendered it). Re-read the tree; if exactly one element
   * has the same role and name, silently retarget the ref to it. Ambiguity or absence is a hard error:
   * guessing could act on the wrong element.
   */
  async function recover(ref: string): Promise<{ objectId: string; backendNodeId: number }> {
    const gone = new Error(`Element ref "${ref}" is no longer on the page. The page changed; take a new snapshot.`);
    const want = refMeta.get(ref);
    if (!want) throw gone;
    const { nodes } = await cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree");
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
      const { object } = await cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId });
      refs.set(ref, backendNodeId);
      return { objectId: object.objectId, backendNodeId };
    } catch {
      throw gone;
    }
  }

  async function center(backendNodeId: number): Promise<{ x: number; y: number }> {
    await cdp
      .send("DOM.scrollIntoViewIfNeeded", { backendNodeId })
      .catch(() => undefined); // best effort; getBoxModel below decides visibility
    let quad: number[];
    try {
      const { model } = await cdp.send<{ model: { content: number[] } }>("DOM.getBoxModel", {
        backendNodeId,
      });
      quad = model.content;
    } catch {
      throw new Error("Element is not visible or has no layout box; it cannot be clicked.");
    }
    const xs = [quad[0], quad[2], quad[4], quad[6]];
    const ys = [quad[1], quad[3], quad[5], quad[7]];
    return {
      x: xs.reduce((a, b) => a + b, 0) / 4,
      y: ys.reduce((a, b) => a + b, 0) / 4,
    };
  }

  async function mouse(type: string, x: number, y: number, extra: Payload = {}) {
    await cdp.send("Input.dispatchMouseEvent", { type, x, y, button: "none", ...extra });
  }

  async function navigateAndWait(start: () => Promise<unknown>): Promise<void> {
    refs = new Map(); // refs from the old document are stale after navigation
    refMeta = new Map();
    // Register the load listener BEFORE starting navigation so a fast load is not missed.
    // Same-document navigations (hash change, history.pushState, SPA back/forward) never fire
    // "load", so they must also end the wait or each one would stall for the full cap.
    const loaded = cdp
      .once(["Page.loadEventFired", "Page.navigatedWithinDocument"], NAV_TIMEOUT_MS)
      .catch(() => "timeout");
    const result = (await start()) as { errorText?: string } | undefined;
    if (result?.errorText) {
      throw new Error(`Navigation failed: ${result.errorText}`);
    }
    // Resolves at the load event; after NAV_TIMEOUT_MS we continue (page may still be loading).
    await loaded;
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
      if (typeof url !== "string" || !(/^https?:\/\//i.test(url) || url === "about:blank")) {
        throw new Error('Navigation needs an http(s) URL such as "https://example.com" (or about:blank).');
      }
      await navigateAndWait(() => cdp.send("Page.navigate", { url }));
    },
    browser_go_back: async () => history(-1),
    browser_go_forward: async () => history(1),

    browser_click: async ({ ref }) => {
      const { backendNodeId } = await resolve(ref);
      const { x, y } = await center(backendNodeId);
      drawCursor("click", x, y);
      await mouse("mouseMoved", x, y);
      await mouse("mousePressed", x, y, { button: "left", clickCount: 1 });
      await mouse("mouseReleased", x, y, { button: "left", clickCount: 1 });
    },
    browser_hover: async ({ ref }) => {
      const { backendNodeId } = await resolve(ref);
      const { x, y } = await center(backendNodeId);
      drawCursor("move", x, y);
      await mouse("mouseMoved", x, y);
    },
    browser_type: async ({ ref, text, submit }) => {
      const { objectId, backendNodeId } = await resolve(ref);
      await cdp.send("DOM.focus", { backendNodeId });
      // Replace existing content: select it, then insertText overwrites the selection.
      await cdp.send("Runtime.callFunctionOn", {
        objectId,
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
      const { objectId } = await resolve(ref);
      const res = await cdp.send<{ result: { value?: { ok: boolean; missing?: string[] } } }>(
        "Runtime.callFunctionOn",
        {
          objectId,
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
      const { objectId, backendNodeId } = await resolve(ref);
      const isFileInput = await cdp.send<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
        objectId,
        returnByValue: true,
        functionDeclaration: `function(){ return this.tagName === 'INPUT' && this.type === 'file'; }`,
      });
      if (isFileInput.result.value) {
        await cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId });
        return;
      }
      // Not an <input type=file> (usually an "Upload" button): catch the chooser its click opens
      // and feed the files to the input behind it, so no native dialog ever appears.
      const opened = cdp.once("Page.fileChooserOpened", FILE_CHOOSER_TIMEOUT_MS);
      opened.catch(() => undefined); // avoid an unhandled rejection if the click itself throws first
      await cdp.send("Page.setInterceptFileChooserDialog", { enabled: true });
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
        await cdp.send("DOM.setFileInputFiles", { files: paths, backendNodeId: chooser.backendNodeId });
      } finally {
        await cdp.send("Page.setInterceptFileChooserDialog", { enabled: false }).catch(() => undefined);
      }
    },
    browser_scroll: async ({ ref, direction, pixels }) => {
      if (ref && !direction) {
        const { backendNodeId } = await resolve(ref);
        await cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId });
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
    browser_screenshot: async () => {
      const { data } = await cdp.send<{ data: string }>("Page.captureScreenshot", {
        format: "png",
      });
      return data;
    },
    browser_get_console_logs: async () => consoleLog(),
    browser_extract: async (p: Payload) => {
      const kind = p.kind as ExtractKind;
      if (!["tables", "links", "jsonld"].includes(kind)) throw new Error(`Unknown extract kind "${String(p.kind)}"`);
      const selector = typeof p.selector === "string" && p.selector ? p.selector.slice(0, 200) : undefined;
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
    const h = await cdp.send<{ currentIndex: number; entries: { id: number }[] }>(
      "Page.getNavigationHistory",
    );
    const target = h.entries[h.currentIndex + delta];
    if (!target) {
      throw new Error(delta < 0 ? "No previous page in history." : "No next page in history.");
    }
    await navigateAndWait(() =>
      cdp.send("Page.navigateToHistoryEntry", { entryId: target.id }),
    );
  }

  return handlers;
}

export const CAPABILITIES = ["snapshotBundle", "waitFor", "scroll", "snapshotMode", "upload", "network", "extract", "pdf", "approval", "tabs"] as const;
