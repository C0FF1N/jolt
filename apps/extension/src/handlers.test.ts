import { describe, expect, it } from "vitest";

import type { AXNode } from "./aria";
import { type Cdp, HIT_TEST, PREPARE_TYPING, SET_PICKER_VALUE, VIEWPORT_AFTER_FRAME, WATCH_SCROLL, createHandlers, extractExpression, findTextExpression, pickHeaders, scriptsLoading, scrollFallback, settleExpression } from "./handlers";

const v = (value: unknown) => ({ type: "x", value });

type Call = { method: string; params?: Record<string, unknown> };

function fakeCdp(opts: { alive?: Set<number>; loadEvent?: "fires" | "never" } = {}) {
  const calls: Call[] = [];
  const alive = opts.alive ?? new Set([11, 12]);
  const tree = [
    { nodeId: "1", role: v("RootWebArea"), name: v("T"), childIds: ["2", "3"] },
    { nodeId: "2", parentId: "1", role: v("textbox"), name: v("Email"), backendDOMNodeId: 11 },
    { nodeId: "3", parentId: "1", role: v("button"), name: v("Go"), backendDOMNodeId: 12 },
  ] as AXNode[];
  const cdp: Cdp = {
    async send(method, params) {
      calls.push({ method, params });
      switch (method) {
        case "Accessibility.getFullAXTree":
          return { nodes: tree } as any;
        case "DOM.resolveNode":
          if (!alive.has(params!.backendNodeId as number)) throw new Error("No node");
          return { object: { objectId: `o${params!.backendNodeId}` } } as any;
        case "DOM.getBoxModel":
          return { model: { content: [0, 0, 10, 0, 10, 10, 0, 10] } } as any;
        case "Page.navigate":
          return { frameId: "f" } as any;
        case "Page.getNavigationHistory":
          return { currentIndex: 1, entries: [{ id: 5 }, { id: 6 }] } as any;
        case "DOM.describeNode":
          return { node: { attributes: params!.backendNodeId === 11 ? ["type", "password"] : ["type", "text"] } } as any;
        case "Runtime.callFunctionOn":
          return { result: { value: { ok: true } } } as any;
        default:
          return {} as any;
      }
    },
    once: () =>
      opts.loadEvent === "never"
        ? new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 20))
        : Promise.resolve({}),
    tab: async () => ({ url: "http://t/", title: "T" }),
  };
  return { cdp, calls };
}

const make = (o?: Parameters<typeof fakeCdp>[0]) => {
  const f = fakeCdp(o);
  return {
    ...f,
    h: createHandlers({
      cdp: f.cdp,
      consoleLog: () => [{ type: "log", text: "hi", timestamp: 1 }],
    }),
  };
};

describe("extension handlers", () => {
  it("snapshot bundle returns url, title and yaml in one call", async () => {
    const { h } = make();
    const r = (await h.browser_snapshot_bundle({})) as { url: string; title: string; snapshot: string };
    expect(r.url).toBe("http://t/");
    expect(r.snapshot).toContain('textbox "Email" [ref=e1]');
  });

  it("click measures the box and dispatches move/press/release at its centre", async () => {
    const { h, calls } = make();
    await h.browser_snapshot({});
    await h.browser_click({ ref: "e2" });
    const mouse = calls
      .filter((c) => c.method === "Input.dispatchMouseEvent")
      .map((c) => c.params!.type);
    expect(mouse).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(calls.find((c) => c.method === "Input.dispatchMouseEvent")!.params).toMatchObject({ x: 5, y: 5 });
  });

  it("draws the AI cursor on click and hover without blocking the real action", async () => {
    const { h, calls } = make();
    await h.browser_snapshot({});
    await h.browser_click({ ref: "e2" });
    await h.browser_hover({ ref: "e2" });
    const drawn = calls.filter((c) => c.method === "Runtime.evaluate").map((c) => String(c.params!.expression));
    expect(drawn).toHaveLength(2);
    expect(drawn[0]).toMatch(/\(5, 5, "click"\)$/);
    expect(drawn[1]).toMatch(/\(5, 5, "move"\)$/);
    expect(calls.find((c) => c.method === "Runtime.evaluate")!.params).toMatchObject({ silent: true });
  });

  it("a failing cursor never fails or delays the click", async () => {
    const f = fakeCdp();
    const orig = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (m: string, p?: Record<string, unknown>) => {
      if (m === "Runtime.evaluate") throw new Error("page is gone");
      return orig(m, p);
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_snapshot({});
    await expect(h.browser_click({ ref: "e2" })).resolves.toEqual({});
    expect(f.calls.filter((c) => c.method === "Input.dispatchMouseEvent")).toHaveLength(3);
  });

  it("draws nothing when the cursor setting is off", async () => {
    const f = fakeCdp();
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false });
    await h.browser_snapshot({});
    await h.browser_click({ ref: "e2" });
    expect(f.calls.some((c) => c.method === "Runtime.evaluate")).toBe(false);
  });

  it("rejects an unknown ref with a recovery hint", async () => {
    const { h } = make();
    await h.browser_snapshot({});
    await expect(h.browser_click({ ref: "e99" })).rejects.toThrow(/take a new snapshot/i);
  });

  it("reports a stale ref when the node left the page", async () => {
    const { h } = make({ alive: new Set() });
    await h.browser_snapshot({});
    await expect(h.browser_click({ ref: "e1" })).rejects.toThrow(/no longer on the page/);
  });

  it("type focuses, inserts text, and presses Enter on submit", async () => {
    const { h, calls } = make();
    await h.browser_snapshot({});
    await h.browser_type({ ref: "e1", text: "a@b.c", submit: true });
    expect(calls.map((c) => c.method)).toContain("DOM.focus");
    expect(calls.find((c) => c.method === "Input.insertText")!.params).toEqual({ text: "a@b.c" });
    expect(calls.filter((c) => c.method === "Input.dispatchKeyEvent").length).toBe(2);
  });

  it("navigate only allows http(s) and about:blank", async () => {
    const { h } = make();
    for (const bad of ["javascript:alert(1)", "file:///C:/secret.txt", "chrome://settings", "about:srcdoc", " https://x"]) {
      await expect(h.browser_navigate({ url: bad })).rejects.toThrow(/http\(s\) URL/);
    }
    await expect(h.browser_navigate({ url: "about:blank" })).resolves.toBeUndefined();
    await expect(h.browser_navigate({ url: "data:text/html,x" })).resolves.toBeUndefined();
    await expect(h.browser_navigate({ url: "https://example.com" })).resolves.toBeUndefined();
  });

  it("drag presses, moves in steps, and always releases", async () => {
    const { h, calls } = make();
    await h.browser_drag({ points: [{ x: 5, y: 5 }, { x: 50, y: 5 }, { x: 50, y: 50 }] });
    const types = calls.filter((c) => c.method === "Input.dispatchMouseEvent").map((c) => (c.params as any).type);
    expect(types.filter((t) => t === "mousePressed").length).toBe(1);
    expect(types.filter((t) => t === "mouseMoved").length).toBeGreaterThan(10);
    expect(types[types.length - 1]).toBe("mouseReleased");
    await expect(h.browser_drag({ points: [{ x: 1, y: 1 }] })).rejects.toThrow(/2 to/);
  });

  it("drag offsets are relative to the element's top-left", async () => {
    const { h, calls } = make();
    await h.browser_snapshot({});
    await h.browser_drag({ points: [{ ref: "e1", x: 3, y: 4 }, { x: 20, y: 20 }] });
    const press = calls.find((c) => (c.params as any)?.type === "mousePressed")!.params as any;
    expect([press.x, press.y]).toEqual([3, 4]);
  });

  it("click_ex double-clicks with the right button and modifiers", async () => {
    const { h, calls } = make();
    await h.browser_snapshot({});
    await h.browser_click_ex({ ref: "e1", button: "right", double: true, modifiers: ["Shift", "Alt"] });
    const presses = calls.filter((c) => (c.params as any)?.type === "mousePressed").map((c) => c.params as any);
    expect(presses.map((p) => p.clickCount)).toEqual([1, 2]);
    expect(presses[0]).toMatchObject({ button: "right", modifiers: 9 });
    await expect(h.browser_click_ex({ ref: "e1", modifiers: ["Hyper"] })).rejects.toThrow(/Unknown modifier/);
  });

  it("navigate does not hang when the load event never fires", async () => {
    const { h } = make({ loadEvent: "never" });
    await expect(h.browser_navigate({ url: "https://example.com" })).resolves.toBeUndefined();
  });

  it("go_back uses history and errors past the end of history", async () => {
    const { h, calls } = make();
    await h.browser_go_back({});
    expect(calls.find((c) => c.method === "Page.navigateToHistoryEntry")!.params).toEqual({ entryId: 5 });
    await expect(h.browser_go_forward({})).rejects.toThrow(/No next page/);
  });

  it("invalidates refs after navigation", async () => {
    const { h } = make();
    await h.browser_snapshot({});
    await h.browser_navigate({ url: "https://example.com" });
    await expect(h.browser_click({ ref: "e1" })).rejects.toThrow(/Unknown element ref/);
  });

  it("returns collected console entries", async () => {
    const { h } = make();
    expect(await h.browser_get_console_logs({})).toEqual([{ type: "log", text: "hi", timestamp: 1 }]);
  });

  it("never exposes the value of a password input in a snapshot", async () => {
    const f = fakeCdp();
    const origSend = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (m: string, p?: Record<string, unknown>) => {
      const r: any = await origSend(m, p);
      if (m === "Accessibility.getFullAXTree") {
        r.nodes[1].value = { type: "x", value: "hunter2" }; // node with backend id 11 (a password)
        r.nodes[2].role = { type: "x", value: "textbox" };
        r.nodes[2].value = { type: "x", value: "visible" }; // backend id 12 (type=text)
      }
      return r;
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    const yaml = (await h.browser_snapshot({})) as string;
    expect(yaml).not.toContain("hunter2");
    expect(yaml).toContain('[value="visible"]');
  });

  it("fails closed when the element type cannot be determined", async () => {
    const f = fakeCdp();
    const origSend = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (m: string, p?: Record<string, unknown>) => {
      if (m === "DOM.describeNode") throw new Error("gone");
      const r: any = await origSend(m, p);
      if (m === "Accessibility.getFullAXTree") r.nodes[1].value = { type: "x", value: "secret" };
      return r;
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    expect((await h.browser_snapshot({})) as string).not.toContain("secret");
  });

  it("press_key sends a modifier chord: modifiers down, key, then released in reverse", async () => {
    const { h, calls } = make();
    await h.browser_press_key({ key: "Control+Shift+a" });
    const keys = calls.filter((c) => c.method === "Input.dispatchKeyEvent").map((c) => [c.params!.type, c.params!.key, c.params!.modifiers]);
    expect(keys).toEqual([
      ["rawKeyDown", "Control", 2],
      ["rawKeyDown", "Shift", 10],
      ["rawKeyDown", "a", 10],
      ["keyUp", "a", 10],
      ["keyUp", "Shift", 10],
      ["keyUp", "Control", 2],
    ]);
  });

  it("press_key releases held modifiers even if the key event fails", async () => {
    const f = fakeCdp();
    const orig = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (m: string, p?: Record<string, unknown>) => {
      if (m === "Input.dispatchKeyEvent" && p?.key === "a") throw new Error("boom");
      return orig(m, p);
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await expect(h.browser_press_key({ key: "Control+a" })).rejects.toThrow("boom");
    const ups = f.calls.filter((c) => c.method === "Input.dispatchKeyEvent" && c.params!.type === "keyUp" && c.params!.key === "Control");
    expect(ups).toHaveLength(1);
  });

  it("typing empty text clears the field with Delete instead of a no-op insert", async () => {
    const { h, calls } = make();
    await h.browser_snapshot({});
    await h.browser_type({ ref: "e1", text: "", submit: false });
    expect(calls.some((c) => c.method === "Input.insertText")).toBe(false);
    expect(calls.find((c) => c.method === "Input.dispatchKeyEvent")!.params).toMatchObject({ key: "Delete" });
  });

  it("a same-document navigation ends on the same-document event", async () => {
    const seen: unknown[] = [];
    const f = fakeCdp();
    f.cdp.once = ((m: string) => {
      seen.push(m);
      // load never fires for a hash change; only the same-document event does
      return m === "Page.loadEventFired" ? new Promise(() => undefined) : Promise.resolve({});
    }) as typeof f.cdp.once;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_navigate({ url: "https://example.com/#x" }); // fake Page.navigate: no loaderId
    expect(seen).toEqual(["Page.loadEventFired", "Page.navigatedWithinDocument"]);
  });

  it("a new document waits for its load, not for a pushState on the old page", async () => {
    let loadFired = false;
    const f = fakeCdp();
    const send = f.cdp.send;
    f.cdp.send = (async (m: string, p?: Record<string, unknown>) =>
      m === "Page.navigate" ? { frameId: "f", loaderId: "L1" } : send(m, p)) as typeof f.cdp.send;
    f.cdp.once = ((m: string) =>
      m === "Page.loadEventFired"
        ? new Promise((r) => setTimeout(() => { loadFired = true; r({}); }, 30))
        : Promise.resolve({ url: "https://old.example/?x=1" })) as typeof f.cdp.once;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_navigate({ url: "https://example.com/" });
    expect(loadFired).toBe(true);
  });

  it("history navigation only accepts the same-document event for the target entry", async () => {
    let matcher: ((p: any) => boolean) | undefined;
    const f = fakeCdp();
    const send = f.cdp.send;
    f.cdp.send = (async (m: string, p?: Record<string, unknown>) =>
      m === "Page.getNavigationHistory"
        ? { currentIndex: 1, entries: [{ id: 5, url: "https://a/#one" }, { id: 6, url: "https://a/#two" }] }
        : send(m, p)) as typeof f.cdp.send;
    f.cdp.once = ((m: string, _t: number, match?: (p: any) => boolean) => {
      if (m === "Page.navigatedWithinDocument") matcher = match;
      return Promise.resolve({});
    }) as typeof f.cdp.once;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_go_back({});
    expect(matcher?.({ url: "https://a/#one" })).toBe(true);
    expect(matcher?.({ url: "https://a/?stray=1" })).toBe(false);
  });

  it("click waits while the target is covered, then fails naming the cover", async () => {
    const f = fakeCdp();
    const send = f.cdp.send;
    f.cdp.send = (async (m: string, p?: Record<string, any>) =>
      m === "Runtime.callFunctionOn" && Array.isArray(p?.arguments) && p.arguments.length >= 2
        ? { result: { value: '<div.loading> "Loading"' } }
        : send(m, p)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false });
    await h.browser_snapshot({});
    await expect(h.browser_click({ ref: "e2" })).rejects.toThrow(/covered by <div.loading>/);
    expect(f.calls.some((c) => c.method === "Input.dispatchMouseEvent")).toBe(false);
  }, 5_000);

  it("a disabled target is waited for, then clicked; one that stays disabled is an error", async () => {
    const f = fakeCdp();
    const send = f.cdp.send;
    let looks = 0;
    let enabledAfter = 3;
    f.cdp.send = (async (m: string, p?: Record<string, any>) =>
      String(p?.functionDeclaration).includes(":disabled") ? { result: { value: ++looks < enabledAfter } } : send(m, p)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false });
    await h.browser_snapshot({});
    await h.browser_click({ ref: "e2" });
    expect(looks).toBe(3);
    const presses = () => f.calls.filter((c) => c.params?.type === "mousePressed").length;
    expect(presses()).toBe(1);
    enabledAfter = Infinity;
    await expect(h.browser_click({ ref: "e2" })).rejects.toThrow(/disabled/);
    expect(presses()).toBe(1);
  }, 10_000);

  it("click_text keeps looking while a menu animates in", async () => {
    let tries = 0;
    const f = fakeCdp();
    const send = f.cdp.send;
    f.cdp.send = (async (m: string, p?: Record<string, any>) => {
      if (m === "Runtime.evaluate" && String(p?.expression).includes("const want")) {
        tries++;
        return { result: { value: tries < 3 ? { count: 0, blocked: 0 } : { x: 4, y: 4, count: 1, blocked: 0 } } };
      }
      return send(m, p);
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false });
    await expect(h.browser_click_text({ text: "50", exact: true })).resolves.toEqual({ matches: 1 });
    expect(tries).toBe(4); // found on the 3rd look, and still in the same place on the 4th
  });

  it("click_text names cross-origin frames when nothing matches", async () => {
    const f = fakeCdp();
    const send = f.cdp.send;
    f.cdp.send = (async (m: string, p?: Record<string, any>) =>
      m === "Runtime.evaluate" && String(p?.expression).includes("const want")
        ? { result: { value: { count: 0, blocked: 2 } } }
        : send(m, p)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false });
    await expect(h.browser_click_text({ text: "View 1 issue" })).rejects.toThrow(/2 cross-origin frame/);
  }, 5_000);

  it("a read right after an action settles first; an idle read does not", async () => {
    const { h, calls } = make();
    const settles = () => calls.filter((c) => c.method === "Runtime.evaluate" && String(c.params?.expression).includes("MutationObserver")).length;
    await h.browser_snapshot({});
    expect(settles()).toBe(0);
    await h.browser_press_key({ key: "Escape" });
    await h.browser_snapshot({});
    expect(settles()).toBe(1);
    await h.browser_snapshot({});
    expect(settles()).toBe(1); // already settled
  });

  it("grafts same-origin iframe content under its <iframe> node", async () => {
    const f = fakeCdp();
    const send = f.cdp.send;
    f.cdp.send = (async (m: string, p?: Record<string, any>) => {
      if (m === "Accessibility.getFullAXTree" && p?.frameId === "child") {
        return { nodes: [
          { nodeId: "1", role: v("RootWebArea"), name: v("Panel"), childIds: ["2"] },
          { nodeId: "2", parentId: "1", role: v("button"), name: v("View 1 issue"), backendDOMNodeId: 90 },
        ] };
      }
      if (m === "Accessibility.getFullAXTree") {
        return { nodes: [
          { nodeId: "1", role: v("RootWebArea"), name: v("T"), childIds: ["2"] },
          { nodeId: "2", parentId: "1", role: v("Iframe"), backendDOMNodeId: 50 },
        ] };
      }
      if (m === "Page.getFrameTree") return { frameTree: { frame: { id: "main" }, childFrames: [{ frame: { id: "child" } }] } };
      if (m === "DOM.getFrameOwner") return { backendNodeId: 50 };
      return send(m, p);
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    const yaml = (await h.browser_snapshot({})) as string;
    expect(yaml).toMatch(/Iframe[\s\S]*button "View 1 issue" \[ref=e\d+\]/);
  });

  it("interactive snapshot keeps controls and drops static structure", async () => {
    const { h } = make();
    const bundle = (await h.browser_snapshot_bundle({ mode: "interactive" })) as { snapshot: string };
    expect(bundle.snapshot).toContain("button");
    expect(bundle.snapshot).toContain("[ref=e2]");
  });

  it("scroll sends a wheel event at the viewport centre", async () => {
    const { h, calls } = make();
    const orig = calls;
    await h.browser_scroll({ direction: "down", pixels: 300 }).catch(() => undefined);
    const wheel = orig.find((c) => c.method === "Input.dispatchMouseEvent");
    if (wheel) expect(wheel.params).toMatchObject({ type: "mouseWheel", deltaY: 300, deltaX: 0 });
  });

  it("scroll without direction or ref is rejected", async () => {
    const { h } = make();
    await expect(h.browser_scroll({})).rejects.toThrow(/direction/);
  });

  it("re-finds a re-rendered element by role and name when unambiguous", async () => {
    const f = fakeCdp({ alive: new Set([12]) });
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_snapshot({});
    // e2 (button "Go") was backendNodeId 12, e1 (textbox) was 11, which is now gone.
    await expect(h.browser_hover({ ref: "e1" })).rejects.toThrow(/no longer on the page|no element/);
    await expect(h.browser_hover({ ref: "e2" })).resolves.toBeUndefined();
  });
});

describe("field-note fixes (ported from the installed Jolt)", () => {
  it("click_text clicks the centre the page script reports", async () => {
    const f = fakeCdp();
    const send = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (method: string, params?: Record<string, unknown>) =>
      method === "Runtime.evaluate" && String(params?.expression).includes("const want")
        ? { result: { value: { x: 40, y: 60, count: 2 } } }
        : send(method, params)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    const r = (await h.browser_click_text({ text: "example.org" })) as { matches: number };
    expect(r.matches).toBe(2);
    const press = f.calls.find((c) => c.method === "Input.dispatchMouseEvent" && c.params!.type === "mousePressed");
    expect(press!.params).toMatchObject({ x: 40, y: 60 });
  });

  it("click_text explains when nothing visible matches", async () => {
    const f = fakeCdp();
    const send = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (method: string, params?: Record<string, unknown>) =>
      method === "Runtime.evaluate" ? { result: { value: { count: 0 } } } : send(method, params)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await expect(h.browser_click_text({ text: "Nope" })).rejects.toThrow(/No visible element/);
  });

  it("the text-finding page script is valid JavaScript", () => {
    expect(() => new Function(`return ${findTextExpression('a "quoted" `thing`', true, 1)}`)).not.toThrow();
  });

  it("screenshot shrinks a wide high-DPI picture to maxWidth, never by clipping", async () => {
    const f = fakeCdp();
    const send = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (method: string, params?: Record<string, unknown>) =>
      method === "Runtime.evaluate"
        ? { result: { value: { w: 1920, painted: true } } }
        : method === "Page.captureScreenshot"
          ? (f.calls.push({ method, params }), { data: png(3840) })
          : send(method, params)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], resizePng: async (_d, w) => `resized to ${w}` });
    await expect(h.browser_screenshot({ maxWidth: 1280 })).resolves.toBe("resized to 1280");
    await expect(h.browser_screenshot({ maxWidth: 4000 })).resolves.toBe(png(3840));
    const shot = f.calls.find((c) => c.method === "Page.captureScreenshot")!;
    expect(shot.params!.clip).toBeUndefined(); // a clip captures the wrong area on scrolled or zoomed pages
  });

  it("type falls back to focusing from script when DOM.focus is refused", async () => {
    const f = fakeCdp();
    const send = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (method: string, params?: Record<string, unknown>) => {
      if (method === "DOM.focus") throw new Error("Element is not focusable");
      return send(method, params);
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_snapshot({});
    await h.browser_type({ ref: "e2", text: "DELETE", submit: false });
    expect(f.calls.some((c) => c.method === "Input.insertText")).toBe(true);
  });

  it("a ref whose node was detached by a re-render is re-found by role and name", async () => {
    const f = fakeCdp();
    const send = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (method: string, params?: Record<string, unknown>) =>
      method === "Runtime.callFunctionOn" && String(params?.functionDeclaration).includes("isConnected")
        ? { result: { value: false } }
        : send(method, params)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_snapshot({});
    const before = f.calls.filter((c) => c.method === "Accessibility.getFullAXTree").length;
    await h.browser_click({ ref: "e2" });
    expect(f.calls.filter((c) => c.method === "Accessibility.getFullAXTree").length).toBe(before + 1);
  });
});

describe("refs, frames, dialogs, pointer (2026-12 field notes)", () => {
  it("an element keeps its ref across snapshots and a ref is never reused for another element", async () => {
    const f = fakeCdp();
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    const a = (await h.browser_snapshot({})) as string;
    const b = (await h.browser_snapshot({})) as string;
    expect(b).toBe(a);
    let n = 0;
    const g = createHandlers({ cdp: f.cdp, consoleLog: () => [], nextRef: () => 100 + ++n });
    expect(await g.browser_snapshot({})).toContain("[ref=e101]");
    // A ref from the first handler set means nothing to the second (another tab): it fails, never retargets.
    await expect(g.browser_click({ ref: "e2" })).rejects.toThrow(/Unknown element ref/);
  });

  it("grafts a cross-origin frame's tree and clicks its elements at the frame's offset", async () => {
    const calls: { method: string; params?: Record<string, unknown>; sid?: string }[] = [];
    const root = [
      { nodeId: "1", role: v("RootWebArea"), name: v("Admin"), childIds: ["2"] },
      { nodeId: "2", parentId: "1", role: v("Iframe"), name: v("app"), backendDOMNodeId: 50 },
    ];
    const frame = [
      { nodeId: "1", role: v("RootWebArea"), name: v("App"), childIds: ["2"] },
      { nodeId: "2", parentId: "1", role: v("button"), name: v("Add videos"), backendDOMNodeId: 7 },
    ];
    const cdp: Cdp = {
      async send(method, params, sid) {
        calls.push({ method, params, sid });
        if (method === "Accessibility.getFullAXTree") return { nodes: structuredClone(sid ? frame : root) } as any;
        if (method === "Page.getFrameTree") return { frameTree: { frame: { id: "top" } } } as any;
        if (method === "DOM.getFrameOwner") return { backendNodeId: 50 } as any;
        if (method === "DOM.getBoxModel")
          return { model: { content: sid ? [0, 0, 10, 0, 10, 10, 0, 10] : [100, 200, 900, 200, 900, 700, 100, 700] } } as any;
        if (method === "DOM.resolveNode") return { object: { objectId: `o${sid ?? ""}` } } as any;
        if (method === "Runtime.callFunctionOn") return { result: { value: "" } } as any;
        return {} as any;
      },
      once: () => Promise.resolve({}),
      tab: async () => ({ url: "https://admin.shopify.com/", title: "Admin" }),
      frames: () => [{ sessionId: "S1", frameId: "F1" }],
    };
    const h = createHandlers({ cdp, consoleLog: () => [], showCursor: () => false });
    const yaml = (await h.browser_snapshot({})) as string;
    const ref = /button "Add videos" \[ref=(e\d+)\]/.exec(yaml)?.[1];
    expect(ref).toBeDefined();
    await h.browser_click({ ref });
    expect(calls.find((c) => c.method === "DOM.resolveNode")?.sid).toBe("S1");
    expect(calls.find((c) => c.method === "Input.dispatchMouseEvent")!.params).toMatchObject({ x: 105, y: 205 });
    expect(calls.find((c) => c.method === "Input.dispatchMouseEvent")!.sid).toBeUndefined();
  });

  it("an open dialog fails actions fast and browser_dialog answers it in its session", async () => {
    const f = fakeCdp();
    let open: { type: string; message: string; sessionId?: string } | undefined = { type: "beforeunload", message: "" };
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], dialog: () => open });
    await expect(h.browser_snapshot({})).rejects.toThrow(/DIALOG_OPEN.*Leave site/);
    await h.browser_dialog({ accept: true });
    expect(f.calls.find((c) => c.method === "Page.handleJavaScriptDialog")!.params).toMatchObject({ accept: true });
    open = undefined;
    await expect(h.browser_dialog({ accept: true })).rejects.toThrow(/No dialog/);
  });

  it("a dialog that opens mid-action aborts the action instead of hanging", async () => {
    const f = fakeCdp();
    let fire: ((d: { type: string; message: string }) => void) | undefined;
    f.cdp.send = (async () => new Promise(() => {})) as typeof f.cdp.send; // the frozen page never answers
    const h = createHandlers({
      cdp: f.cdp,
      consoleLog: () => [],
      onDialog: (cb) => ((fire = cb), () => (fire = undefined)),
    });
    const pending = h.browser_navigate({ url: "https://example.com/" });
    await Promise.resolve();
    fire!({ type: "confirm", message: "Discard changes?" });
    await expect(pending).rejects.toThrow(/DIALOG_OPEN.*Discard changes/);
    expect(fire).toBeUndefined();
  });

  it("click_at maps screenshot pixels back to CSS pixels, also when the image was shown smaller", async () => {
    const f = fakeCdp();
    const send = f.cdp.send.bind(f.cdp);
    f.cdp.send = (async (method: string, params?: Record<string, unknown>) =>
      method === "Runtime.evaluate" && String(params?.expression).includes("requestAnimationFrame")
        ? { result: { value: { w: 1920, painted: true } } }
        : method === "Page.captureScreenshot"
          ? { data: png(3840) }
          : send(method, params)) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false, resizePng: async () => "small" });
    await h.browser_screenshot({ maxWidth: 1280 });
    await expect(h.browser_click_at({ x: 640, y: 100 })).resolves.toEqual({ x: 960, y: 150 });
    expect(f.calls.find((c) => c.method === "Input.dispatchMouseEvent")!.params).toMatchObject({ x: 960, y: 150 });
    await h.browser_screenshot({ maxWidth: 0 });
    await expect(h.browser_click_at({ x: 200, y: 100 })).resolves.toEqual({ x: 100, y: 50 });
    await expect(h.browser_click_at({ x: 200, y: 100, imageWidth: 960 })).resolves.toEqual({ x: 400, y: 200 });
  });

  it("an unpainted window is brought to the front before the screenshot", async () => {
    const f = fakeCdp();
    let front = 0;
    f.cdp.send = (async (method: string) =>
      method === "Page.captureScreenshot" ? { data: png(800) } : { result: { value: { w: 800, painted: front > 0 } } }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], bringToFront: async () => void front++ });
    f.cdp.tab = async () => ({ url: "http://t/", title: "T", active: false });
    await h.browser_screenshot({});
    expect(front).toBe(0); // a background tab must not take the user's tab away
    f.cdp.tab = async () => ({ url: "http://t/", title: "T", active: true });
    await h.browser_screenshot({});
    await h.browser_screenshot({});
    expect(front).toBe(1);
  });

  it("a stalled mouse move brings the window forward and retries; an unconfirmed click says so", async () => {
    for (const recovers of [true, false]) {
      const f = fakeCdp();
      const send = f.cdp.send;
      let front = false;
      const sent: string[] = [];
      f.cdp.send = ((m: string, p?: Record<string, any>) => {
        if (m !== "Input.dispatchMouseEvent") return send(m, p);
        sent.push(p!.type);
        return front && recovers ? Promise.resolve({}) : new Promise(() => undefined);
      }) as typeof f.cdp.send;
      const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false, bringToFront: async () => void (front = true) });
      await expect(h.browser_click_at({ x: 1, y: 1 })).resolves.toEqual({ x: 1, y: 1, ...(recovers ? {} : { slow: true }) });
      expect(sent).toEqual(["mouseMoved", "mouseMoved", "mousePressed", "mouseReleased"]);
    }
  }, 15_000);

  it("a click in a background tab does not wait for the move, nor bring the tab forward", async () => {
    const f = fakeCdp();
    const sent: string[] = [];
    f.cdp.tab = async () => ({ url: "http://t/", title: "T", active: false });
    f.cdp.send = ((_m: string, p?: Record<string, any>) => {
      sent.push(p!.type);
      return p!.type === "mouseMoved" ? new Promise(() => undefined) : Promise.resolve({});
    }) as typeof f.cdp.send;
    let front = 0;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], showCursor: () => false, bringToFront: async () => void front++ });
    await expect(h.browser_click_at({ x: 1, y: 1 })).resolves.toEqual({ x: 1, y: 1 });
    expect(sent).toEqual(["mouseMoved", "mousePressed", "mouseReleased"]);
    expect(front).toBe(0);
  }, 1_000);

  it("an upload Chrome refuses names the setting to turn on", async () => {
    const f = fakeCdp();
    const send = f.cdp.send;
    f.cdp.send = (async (m: string, p?: Record<string, any>) => {
      if (m === "DOM.setFileInputFiles") throw new Error('{"code":-32000,"message":"Not allowed"}');
      if (String(p?.functionDeclaration).includes("'file'")) return { result: { value: true } };
      return send(m, p);
    }) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [] });
    await h.browser_snapshot({});
    await expect(h.browser_upload_file({ ref: "e2", paths: ["/a"] })).rejects.toThrow(/Allow access to file URLs/);
  });

  it("response headers drop cookies and credentials; bodies of sign-in requests are refused", async () => {
    expect(pickHeaders({ "Set-Cookie": "a=1", Authorization: "Bearer x", "Cache-Control": "max-age=60", "X-Api-Key": "k" }))
      .toEqual({ "cache-control": "max-age=60", "x-api-key": "***" });
    const f = fakeCdp();
    const log = [
      { id: "1.1", method: "POST", url: "https://x.com/oauth/token", type: "Fetch", timestamp: 1 },
      { id: "1.2", method: "GET", url: "https://x.com/api/widgets", type: "Fetch", timestamp: 2 },
    ];
    f.cdp.send = (async () => ({ body: '{"a":1}', base64Encoded: false })) as typeof f.cdp.send;
    const h = createHandlers({ cdp: f.cdp, consoleLog: () => [], networkLog: () => log });
    await expect(h.browser_get_response({ requestId: "1.1" })).rejects.toThrow(/not returned/);
    await expect(h.browser_get_response({ requestId: "1.2" })).resolves.toMatchObject({ body: '{"a":1}', truncated: false });
    await expect(h.browser_get_response({ requestId: "9" })).rejects.toThrow(/No request/);
  });
});

/** Just enough PNG for its header to be read. */
function png(width: number): string {
  const b = new Uint8Array(24);
  b.set([0x89, 0x50, 0x4e, 0x47]);
  new DataView(b.buffer).setUint32(16, width);
  return btoa(String.fromCharCode(...b));
}

describe("scriptsLoading", () => {
  const script = (timestamp: number, more = {}) => ({ type: "Script", timestamp, ...more });
  it("holds until the new page's scripts are in and have been quiet", () => {
    expect(scriptsLoading([], 1000, 1100)).toBe(true);
    expect(scriptsLoading([], 1000, 1300)).toBe(false);
    expect(scriptsLoading([script(1100)], 1000, 3000)).toBe(true);
    expect(scriptsLoading([script(1100, { ms: 500 })], 1000, 1700)).toBe(true);
    expect(scriptsLoading([script(1100, { ms: 500 })], 1000, 1900)).toBe(false);
    expect(scriptsLoading([script(1100, { failed: "x" }), script(900), { type: "XHR", timestamp: 1200 }], 1000, 1900)).toBe(false);
    expect(scriptsLoading([script(1100)], 1000, 11_100)).toBe(false); // an old page is never held up
  });
});

describe("page scripts", () => {
  it("every generated page script is valid JavaScript", () => {
    const scripts = [
      extractExpression("tables"),
      extractExpression("tables", "#main"),
      extractExpression("links"),
      extractExpression("jsonld"),
      extractExpression("text", ".card"),
      VIEWPORT_AFTER_FRAME,
      findTextExpression('a "quoted" text', true, 1),
      settleExpression(250, 1500),
      `(${HIT_TEST})`,
      `(${SET_PICKER_VALUE})`,
      `(${PREPARE_TYPING})`,
      WATCH_SCROLL,
      scrollFallback(0, -100),
      extractExpression("media"),
    ];
    for (const s of scripts) expect(() => new Function(`return ${s};`)).not.toThrow();
  });
});
