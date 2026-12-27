/**
 * "Your turn": hand the page to the user for a step only they should do (sign-in, 2FA, a CAPTCHA), and
 * optionally record that step as macro steps.
 *
 * The page script runs in Jolt's own isolated world, so the page can neither call the binding it reports
 * through nor read what it holds, and it only listens to trusted (real) input. The card is CSSOM only, in a
 * closed shadow root, for the same CSP reasons as the cursor (see cursor.ts).
 */
import { type Cdp, sanitizeUrl } from "./handlers";

export type RecordedStep = Record<string, unknown> & { action: string };
export type HandoffResult = { done?: boolean; waiting?: boolean; steps?: RecordedStep[]; skipped?: number; url?: string };

export const HANDOFF_WORLD = "jolt-handoff";
export const HANDOFF_BINDING = "__joltHandoff";
/** One less than a macro may have: the first step opens the page the recording started on. */
export const MAX_RECORDED = 29;

/** Script for Page.addScriptToEvaluateOnNewDocument: it comes back by itself after every navigation. */
export function handoffScript(o: { message: string; record: boolean; id: string }): string {
  const { message, record, id } = o; // `o` may carry more than the page should get
  return `(${PAGE.toString()})(${JSON.stringify({ message, record, id })}, ${JSON.stringify(HANDOFF_BINDING)})`;
}
/** Takes the card down and stops listening, in the isolated world of the current document. */
export const HANDOFF_OFF = "globalThis.__joltStop && globalThis.__joltStop()";

/** Self-contained: it is sent to the page as source, so it must not use anything outside itself. */
function PAGE(o: { message: string; record: boolean; id: string }, binding: string): void {
  const w = globalThis as any;
  if (w.__joltId === o.id) return; // already running in this document
  w.__joltStop?.();
  w.__joltId = o.id;
  const tell = (m: object) => w[binding]?.(JSON.stringify({ ...m, id: o.id }));
  const stop = new AbortController();
  let host: HTMLElement | undefined;
  w.__joltStop = () => {
    stop.abort();
    host?.remove();
    w.__joltId = undefined;
  };

  const card = () => {
    if (stop.signal.aborted || window !== window.top || !document.documentElement) return;
    const make = (tag: string, css: string, text = "") => {
      const n = document.createElement(tag);
      n.style.cssText = css;
      n.textContent = text;
      return n;
    };
    host = document.createElement("jolt-card");
    host.style.cssText = "all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483647;";
    const root = host.attachShadow({ mode: "closed" });
    const font = "font:14px/1.45 system-ui,sans-serif;";
    const box = make("section", `${font}box-sizing:border-box;width:300px;max-width:calc(100vw - 32px);padding:14px 16px;border-radius:12px;background:#12151A;color:#F2F4F7;border:1px solid #39404D;box-shadow:0 8px 28px rgba(0,0,0,.4);`);
    box.setAttribute("aria-label", "Jolt");
    const head = make("div", `${font}font-weight:600;color:#C6FF3D;`, o.record ? "Jolt is recording your steps" : "Your turn");
    head.setAttribute("role", "status");
    const text = make("p", `${font}margin:4px 0 0;max-height:120px;overflow:auto;overflow-wrap:anywhere;`, o.message);
    const note = make("p", `${font}font-size:12px;margin:6px 0 0;color:#AEB6C4;`, o.record ? "Clicks and typed text are saved on this computer. Passwords are not." : "Your AI is waiting. It can continue when you press Done.");
    const row = make("div", "display:flex;gap:8px;margin-top:12px;");
    const button = (label: string, colours: string, done: boolean) => {
      const b = make("button", `${font}font-weight:600;padding:6px 14px;border-radius:8px;cursor:pointer;${colours}`, label);
      b.addEventListener("click", (e) => {
        if (e.isTrusted) tell({ done });
      });
      b.addEventListener("focus", () => (b.style.outline = "2px solid #F2F4F7"));
      b.addEventListener("blur", () => (b.style.outline = ""));
      row.append(b);
    };
    button("Done", "background:#C6FF3D;color:#0B0D10;border:1px solid #C6FF3D;", true);
    button("Cancel", "background:transparent;color:#F2F4F7;border:1px solid #6B7486;", false);
    box.append(head, text, note, row);
    root.append(box);
    document.documentElement.append(host);
  };
  if (document.documentElement && document.readyState !== "loading") card();
  else document.addEventListener("DOMContentLoaded", card, { once: true, signal: stop.signal });
  if (!o.record) return;

  // ── recorder ──
  const clean = (s: unknown) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, 120);
  const roleOf = (el: Element): string => {
    const own = el.getAttribute("role");
    if (own) return own.split(" ")[0];
    const type = (el as HTMLInputElement).type;
    switch (el.tagName) {
      case "A": return "link";
      case "BUTTON": case "SUMMARY": return "button";
      case "TEXTAREA": return "textbox";
      case "SELECT": return (el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1 ? "listbox" : "combobox";
      case "INPUT":
        if (["button", "submit", "reset", "image", "file"].includes(type)) return "button";
        if (type === "checkbox" || type === "radio") return type;
        if (type === "range") return "slider";
        if (type === "number") return "spinbutton";
        if (type === "search") return "searchbox";
        if (el.hasAttribute("list")) return "combobox";
        return ["text", "email", "tel", "url", "password"].includes(type) ? "textbox" : "";
    }
    return (el as HTMLElement).isContentEditable ? "textbox" : "";
  };
  /** Visible text the way Chrome names an element: without parts hidden from assistive technology. */
  const textOf = (el: Element): string => {
    if (!el.querySelector("[aria-hidden=true],slot")) return clean((el as HTMLElement).innerText);
    // A web component's text sits outside its button, in what fills the button's <slot>.
    const read = (n: Node): string => {
      if (n.nodeType === 3) return n.nodeValue ?? "";
      if (!(n instanceof Element) || n.getAttribute("aria-hidden") === "true") return "";
      const css = getComputedStyle(n);
      if (css.display === "none" || css.visibility === "hidden") return "";
      const filled = n.tagName === "SLOT" ? (n as HTMLSlotElement).assignedNodes({ flatten: true }) : [];
      const text = (filled.length ? filled : Array.from((n.shadowRoot ?? n).childNodes)).map(read).join("");
      return css.display.startsWith("inline") || css.display === "contents" ? text : ` ${text} `;
    };
    return clean(read(el));
  };
  const nameOf = (el: Element): string => {
    const ids = el.getAttribute("aria-labelledby");
    const byId = ids && clean(ids.split(/\s+/).map((i) => (el.getRootNode() as Document).getElementById?.(i)?.textContent ?? "").join(" "));
    const e = el as HTMLInputElement;
    const field = ["INPUT", "TEXTAREA", "SELECT"].includes(el.tagName);
    const label = clean(Array.from(e.labels ?? []).map((l) => {
      const copy = l.cloneNode(true) as Element;
      copy.querySelectorAll("select,textarea,input").forEach((n) => n.remove());
      return copy.textContent;
    }).join(" "));
    const isButton = el.tagName === "INPUT" && ["button", "submit", "reset"].includes(e.type);
    return (
      byId || clean(el.getAttribute("aria-label")) || label || (isButton ? clean(e.value) || (e.type === "submit" ? "Submit" : "") : "") ||
      (field || e.isContentEditable ? "" : textOf(el) || clean(el.querySelector("img[alt]")?.getAttribute("alt"))) ||
      clean(el.getAttribute("title")) || clean(el.getAttribute("placeholder"))
    );
  };
  const drawn = (el: Element) => el.getClientRects().length > 0;
  /** Every element of a role in page order, also inside web components. */
  const withRole = (role: string, root: ParentNode = document, out: Element[] = []): Element[] => {
    for (const n of Array.from(root.querySelectorAll("*"))) {
      if (roleOf(n) === role) out.push(n);
      if (n.shadowRoot) withRole(role, n.shadowRoot, out);
    }
    return out;
  };
  /** How a replay finds this element again; `nth` when others share its role and name. */
  const findOf = (el: Element) => {
    const role = roleOf(el), name = nameOf(el);
    if (!role && !name) return undefined;
    const peers = withRole(role).filter((n) => n === el || drawn(n));
    // "Issues (27)" is "Issues (28)" tomorrow: leave the count out when the rest is enough to tell it apart.
    const bare = name.replace(/\s*\(\d[\d.,]*[km]?\+?\)$/i, "");
    const text = bare && bare !== name && !peers.some((n) => n !== el && nameOf(n).toLowerCase().includes(bare.toLowerCase())) ? bare : name;
    // Without a name a replay sees every element of the role, so count them all.
    const nth = (name ? peers.filter((n) => n === el || nameOf(n) === name) : peers).indexOf(el);
    return { ...(role ? { role } : {}), ...(text ? { text } : {}), ...(nth > 0 ? { nth } : {}) };
  };
  const step = (s: object, el?: Element) => {
    if (!el) return tell({ step: s });
    const find = findOf(el);
    tell(find ? { step: { ...s, find } } : { skipped: true });
  };
  const target = (e: Event) => {
    const t = e.composedPath()[0];
    return e.isTrusted && t instanceof Element && e.target !== host ? t : undefined;
  };
  const isText = (el: Element): el is HTMLInputElement =>
    el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && !["button", "submit", "reset", "image", "file", "checkbox", "radio"].includes((el as HTMLInputElement).type));
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "").slice(0, 40);
  /** Secrets become {{placeholders}} here, in the page: their value never leaves it. */
  const valueOf = (el: HTMLInputElement): string => {
    const auto = el.autocomplete ?? "";
    if (el.type === "password" || w.__joltSecret?.has(el)) return "{{password}}";
    if (/^(cc-|one-time-code)/.test(auto)) return `{{${slug(auto)}}}`;
    return el.value.slice(0, 5000);
  };
  // "Show password" turns the field into a text field: remember what it was.
  w.__joltSecret ??= new WeakSet();
  const typed = new Map<Element, string>();
  let entered = 0;
  const typeInto = (el: HTMLInputElement, submit: boolean) => {
    const text = valueOf(el);
    if (typed.get(el) === el.value && !submit) return;
    typed.set(el, el.value);
    step({ action: "type", text, ...(submit ? { submit: true } : {}) }, el);
  };
  const on = (type: string, fn: (el: Element, e: any) => void) =>
    window.addEventListener(type, (e) => { const el = target(e); if (el) fn(el, e); }, { capture: true, signal: stop.signal });

  on("focusin", (el) => { if ((el as HTMLInputElement).type === "password") w.__joltSecret.add(el); });
  on("change", (el) => {
    if (el.tagName === "SELECT") step({ action: "select_option", values: Array.from((el as HTMLSelectElement).selectedOptions).map((x) => x.label) }, el);
    else if ((el as HTMLInputElement).type === "file") step({ action: "upload_file", paths: ["{{file}}"] }, el);
    else if (isText(el)) typeInto(el, false);
  });
  on("focusout", (el) => {
    const h = el as HTMLElement;
    if (h.isContentEditable && typed.has(h)) step({ action: "type", text: h.innerText.slice(0, 5000) }, h);
    typed.delete(h);
  });
  /** The field being typed in: picking a suggestion can take its text away before it reports a change. */
  let typing: HTMLInputElement | undefined;
  on("input", (el) => {
    if ((el as HTMLElement).isContentEditable) typed.set(el, "");
    typing = isText(el) ? el : undefined;
  });
  on("keydown", (el, e: KeyboardEvent) => {
    if (e.isComposing || e.repeat) return;
    if (e.key === "Enter" && el.tagName === "INPUT" && isText(el)) {
      entered = Date.now();
      typeInto(el, true);
    }
    else if (e.key === "Escape") step({ action: "press_key", key: "Escape" });
  });
  let clicked: { hit: Element; at: number } | undefined;
  on("click", (el, e: MouseEvent) => {
    const ACT = "a[href],button,summary,input,select,textarea,label,[role=button],[role=link],[role=tab],[role=option],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=checkbox],[role=radio],[role=switch],[role=treeitem],[role=gridcell]";
    let hit = el.closest(ACT);
    if (hit?.tagName === "LABEL") hit = (hit as HTMLLabelElement).control ?? hit;
    if (hit && (isText(hit) || hit.tagName === "SELECT" || (hit as HTMLInputElement).type === "file")) return; // its value is what counts
    if (typing && typing !== hit && typing.value) typeInto(typing, false);
    typing = undefined;
    // Enter in a form also "clicks" its submit button: the typed Enter already says that.
    if (e.detail === 0 && Date.now() - entered < 200) return;
    if (hit && roleOf(hit)) {
      // Clicking a label clicks its checkbox too: one step, not two.
      const again = clicked?.hit === hit && e.timeStamp - clicked.at < 50;
      clicked = { hit, at: e.timeStamp };
      return again ? undefined : step({ action: "click" }, hit);
    }
    if ((el as HTMLElement).isContentEditable) return;
    const text = clean((el as HTMLElement).innerText);
    // The space around other texts (a player's bar, a panel) is not a label: a replay would look for
    // "Loaded: 19% 1:14". Kept when it holds no progress or running time, and looks clickable if there are several.
    const several = Array.from(el.querySelectorAll("*")).filter((n) => Array.from(n.childNodes).some((c) => c.nodeType === 3 && clean(c.nodeValue))).length > 1;
    const running = el.children.length > 0 && /\d%|\d:\d\d/.test(text);
    const label = !running && (!several || getComputedStyle(el).cursor === "pointer");
    if (label && text && text.length <= 80) step({ action: "click_text", text, exact: true });
    else tell({ skipped: true });
  });
}

/** Add a recorded step, folding what a replay does not need twice. */
export function addStep(steps: RecordedStep[], s: RecordedStep): void {
  const last = steps[steps.length - 1];
  const same = last && JSON.stringify(last.find) === JSON.stringify(s.find);
  // Once sent with Enter, the next text in the same field is a new entry.
  if (last && same && last.action === s.action && !last.submit && (s.action === "type" || s.action === "select_option")) steps[steps.length - 1] = s; // the final value
  else steps.push(s);
}

/** A saved macro must not hold a token from the address bar. */
const startUrl = (raw: string) => (sanitizeUrl(raw, Infinity) === raw || !URL.canParse(raw) ? raw : raw.split(/[?#]/)[0]);

const EXPIRES_MS = 10 * 60_000;

export type History = { currentIndex: number; entries: { id: number; url: string; transitionType?: string }[] };
/** A page's own "Back" button may take this long to go back; until then the going back is that click's doing. */
const CLICK_NAV_MS = 3_000;

/**
 * What the user did in the browser itself between two looks at the tab's history: Back, Forward, or an
 * address or bookmark opened. Nothing for a page opened by a link or form: that click is a step already.
 */
export function historySteps(before: History, after: History): RecordedStep[] {
  const now = after.entries[after.currentIndex];
  if (!now || now.id === before.entries[before.currentIndex]?.id) return [];
  const was = before.entries.findIndex((e) => e.id === now.id);
  if (was >= 0) {
    const by = was - before.currentIndex;
    return Array.from({ length: Math.abs(by) }, () => ({ action: by < 0 ? "go_back" : "go_forward" }));
  }
  const opened = /^(typed|generated|keyword|auto_bookmark)/.test(now.transitionType ?? "") && /^https?:/.test(now.url);
  return opened ? [{ action: "navigate", url: startUrl(now.url) }] : [];
}

type Active = {
  id: string; message: string; record: boolean; steps: RecordedStep[]; skipped: number; url: string;
  scripts: { identifier: string; sid?: string }[]; result?: HandoffResult; wake?: () => void; expiry?: ReturnType<typeof setTimeout>;
  /** Recording: the tab's history as last seen, when the last step came, and whether a page opened since. */
  history?: History; steppedAt: number; moved: boolean; looking: Promise<void>;
};

/** One tab's hand-off. `front` shows the tab to the user; `changed` runs when it starts or ends. */
export function createHandoff(cdp: Cdp, front: () => Promise<void>, changed: () => void) {
  let now: Active | undefined;

  function add(h: Active, s: RecordedStep): void {
    if (h.steps.length >= MAX_RECORDED) h.skipped++;
    else addStep(h.steps, s);
  }

  /** Chrome refuses this for a moment while one page replaces another ("Not attached to an active page"): ask again. */
  async function readHistory(): Promise<History | undefined> {
    for (let i = 0; i < 20; i++) {
      const got = await cdp.send<History>("Page.getNavigationHistory").catch(() => undefined);
      if (got?.entries) return got;
      await new Promise((r) => setTimeout(r, 50));
    }
    return undefined;
  }

  async function arm(h: Active, sid?: string): Promise<void> {
    await cdp.send("Runtime.addBinding", { name: HANDOFF_BINDING, executionContextName: HANDOFF_WORLD }, sid);
    const { identifier } = await cdp.send<{ identifier: string }>(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: handoffScript(h), worldName: HANDOFF_WORLD, runImmediately: true },
      sid,
    );
    h.scripts.push({ identifier, sid });
  }

  async function disarm(h: Active): Promise<void> {
    const run = async (source: string, sid?: string) => {
      const { identifier } = await cdp.send<{ identifier: string }>("Page.addScriptToEvaluateOnNewDocument", { source, worldName: HANDOFF_WORLD, runImmediately: true }, sid);
      await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sid);
    };
    await Promise.all(
      h.scripts.map(async ({ identifier, sid }) => {
        await cdp.send("Page.removeScriptToEvaluateOnNewDocument", { identifier }, sid);
        await run(HANDOFF_OFF, sid);
      }).map((p) => p.catch(() => undefined)), // the frame or tab may be gone
    );
  }

  function finish(result: HandoffResult): void {
    const h = now;
    if (!h || h.result) return;
    h.result = result;
    clearTimeout(h.expiry);
    void disarm(h);
    h.wake?.();
    changed();
  }

  const expireLater = (h: Active) => {
    clearTimeout(h.expiry);
    h.expiry = setTimeout(() => finish({ done: false }), EXPIRES_MS);
  };

  return {
    /** What the user is being asked, while it is their turn. */
    message: () => (now && !now.result ? now.message : undefined),
    finish: (done: boolean) => finish({ done }),

    /** Same message again = keep waiting for the same hand-off (MCP clients limit how long one call may take). */
    async run(o: { message: string; waitMs: number; record: boolean }): Promise<HandoffResult> {
      if (!now || now.message !== o.message || now.record !== o.record) {
        finish({ done: false });
        const h: Active = { id: crypto.randomUUID(), message: o.message, record: o.record, steps: [], skipped: 0, scripts: [], steppedAt: 0, moved: false, looking: Promise.resolve(), url: startUrl((await cdp.tab()).url) };
        now = h;
        expireLater(h);
        await front().catch(() => undefined);
        if (h.record) h.history = await readHistory();
        await arm(h);
        if (h.record) for (const f of cdp.frames?.() ?? []) await arm(h, f.sessionId).catch(() => undefined);
        changed();
      }
      const h = now;
      expireLater(h);
      if (!h.result) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, o.waitMs);
          h.wake = () => {
            clearTimeout(timer);
            resolve();
          };
        });
      }
      if (!h.result) return { waiting: true };
      await h.looking; // Back pressed just before Done
      if (now === h) now = undefined;
      return { ...h.result, ...(h.record ? { steps: h.steps, skipped: h.skipped, url: h.url } : {}) };
    },

    /** Runtime.bindingCalled. */
    onBinding(payload: unknown): void {
      const h = now;
      if (!h || h.result) return;
      let m: { id?: string; done?: boolean; skipped?: boolean; step?: RecordedStep };
      try {
        m = JSON.parse(String(payload));
      } catch {
        return;
      }
      if (m.id !== h.id) return;
      if (typeof m.done === "boolean") finish({ done: m.done });
      else if (m.skipped) h.skipped++;
      else if (m.step) {
        h.steppedAt = Date.now();
        h.moved = false;
        add(h, m.step);
      }
    },

    /** The tab shows another page (or another state of an app): note it when the user did that in the browser itself. */
    onNavigated(): void {
      const h = now;
      if (!h?.record || h.result) return;
      const byStep = !h.moved && Date.now() - h.steppedAt < CLICK_NAV_MS;
      h.moved = true;
      h.looking = h.looking.then(async () => {
        const after = await readHistory();
        if (!after) return;
        if (h.history && !byStep) for (const s of historySteps(h.history, after)) add(h, s);
        h.history = after;
      });
    },

    /** A cross-origin frame appeared (a sign-in or payment form): record in it too. */
    onFrame(sid: string): void {
      if (now?.record && !now.result) void arm(now, sid).catch(() => undefined);
    },
  };
}
export type Handoff = ReturnType<typeof createHandoff>;
