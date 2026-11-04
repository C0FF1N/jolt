import { describe, expect, it } from "vitest";

import { createHandlers, filterNetwork, sanitizeUrl, type NetEntry } from "./handlers";

const e = (url: string, extra: Partial<NetEntry> = {}): NetEntry => ({
  method: "GET",
  url,
  type: "XHR",
  status: 200,
  timestamp: 1,
  ...extra,
});

describe("sanitizeUrl", () => {
  it("masks token-like query values and keeps the rest", () => {
    const out = sanitizeUrl("https://a.com/api?page=2&access_token=abc123&apiKey=zzz");
    expect(out).toContain("page=2");
    expect(out).not.toContain("abc123");
    expect(out).not.toContain("zzz");
  });

  it("clamps very long and non-URL strings", () => {
    expect(sanitizeUrl(`https://a.com/${"x".repeat(900)}`).length).toBeLessThanOrEqual(301);
    expect(sanitizeUrl("data:text/plain,hi")).toBe("data:text/plain,hi");
  });
});

describe("filterNetwork", () => {
  const log = [
    e("https://a.com/api/users"),
    e("https://a.com/logo.png", { type: "Image" }),
    e("https://a.com/api/pay", { status: 500 }),
    e("https://a.com/api/x", { status: undefined, failed: "net::ERR_FAILED" }),
  ];

  it("filters by url text, type and failures", () => {
    expect(filterNetwork(log, { filter: "/API/" })).toHaveLength(3);
    expect(filterNetwork(log, { type: "image" })).toHaveLength(1);
    expect(filterNetwork(log, { failedOnly: true }).map((r) => r.url)).toEqual(["https://a.com/api/pay", "https://a.com/api/x"]);
  });

  it("returns the newest N and clamps the limit", () => {
    expect(filterNetwork(log, { limit: 2 }).map((r) => r.url)).toEqual(["https://a.com/api/pay", "https://a.com/api/x"]);
    expect(filterNetwork(log, { limit: 0 })).toHaveLength(1);
  });
});

describe("browser_get_network handler", () => {
  it("serves the buffer through the filter", async () => {
    const h = createHandlers({
      cdp: { send: async () => ({}) as never, once: async () => ({}), tab: async () => ({ url: "", title: "" }) },
      consoleLog: () => [],
      networkLog: () => [e("https://a.com/api/1"), e("https://a.com/img.png", { type: "Image" })],
    });
    expect(await h.browser_get_network({ type: "XHR" })).toHaveLength(1);
  });
});

import { extractExpression } from "./handlers";

const run = (expr: string, document: unknown) => new Function("document", `return ${expr}`)(document);

describe("extractExpression", () => {
  it("compiles for every kind", () => {
    for (const k of ["tables", "links", "jsonld"] as const) {
      expect(() => new Function("document", `return ${extractExpression(k, "#a > b")}`)).not.toThrow();
    }
  });

  it("reads links, collapsing whitespace", () => {
    const doc = {
      querySelectorAll: () => [{ innerText: "  Buy \n now ", getAttribute: () => null, href: "https://a.com/buy" }],
    };
    expect(run(extractExpression("links"), doc)).toEqual({ data: [{ text: "Buy now", href: "https://a.com/buy" }] });
  });

  it("reports a selector that matches nothing instead of throwing", () => {
    const doc = { querySelector: () => null };
    expect(run(extractExpression("tables", ".missing"), doc)).toEqual({ error: "selector matched nothing" });
  });

  it("embeds the selector as a JSON string (no injection)", () => {
    expect(extractExpression("links", `a"); alert(1); ("`)).toContain(JSON.stringify(`a"); alert(1); ("`));
  });
});

describe("browser_extract / browser_save_pdf handlers", () => {
  const mk = (value: unknown) =>
    createHandlers({
      cdp: { send: async () => value as never, once: async () => ({}), tab: async () => ({ url: "", title: "" }) },
      consoleLog: () => [],
    });

  it("returns extracted data and rejects unknown kinds", async () => {
    expect(await mk({ result: { value: { data: [1] } } }).browser_extract({ kind: "links" })).toEqual([1]);
    await expect(mk({}).browser_extract({ kind: "cookies" })).rejects.toThrow(/Unknown extract kind/);
    await expect(mk({ result: { value: { error: "selector matched nothing" } } }).browser_extract({ kind: "links" })).rejects.toThrow(/matched nothing/);
  });

  it("returns the PDF as base64", async () => {
    expect(await mk({ data: "JVBERg==" }).browser_save_pdf({})).toBe("JVBERg==");
  });
});

describe("browser_approval handler", () => {
  const mk = (approve?: (s: string) => Promise<boolean>) =>
    createHandlers({
      cdp: { send: async () => ({}) as never, once: async () => ({}), tab: async () => ({ url: "", title: "" }) },
      consoleLog: () => [],
      approve,
    });

  it("denies by default and when the summary is missing", async () => {
    expect(await mk().browser_approval({ summary: "Click Delete" })).toEqual({ approved: false });
    expect(await mk(async () => true).browser_approval({})).toEqual({ approved: false });
  });

  it("returns what the user chose, with the summary clamped", async () => {
    let seen = "";
    const h = mk(async (s) => ((seen = s), true));
    expect(await h.browser_approval({ summary: "x".repeat(500) })).toEqual({ approved: true });
    expect(seen).toHaveLength(200);
  });
});

import { isWebUrl, type TabsApi } from "./handlers";

describe("browser_tabs handler", () => {
  const calls: string[] = [];
  const api: TabsApi = {
    list: async () => [{ id: 1, title: "a", url: "https://a.com", current: true }],
    open: async (u) => (calls.push(`open ${u}`), { id: 2, title: "", url: u, current: true }),
    switchTo: async (id) => (calls.push(`switch ${id}`), { id, title: "", url: "", current: true }),
    close: async (id) => void calls.push(`close ${id}`),
  };
  const h = createHandlers({
    cdp: { send: async () => ({}) as never, once: async () => ({}), tab: async () => ({ url: "", title: "" }) },
    consoleLog: () => [],
    tabs: api,
  });

  it("only opens plain web pages", async () => {
    expect(isWebUrl("https://a.com/x")).toBe(true);
    for (const bad of ["chrome://settings", "file:///c:/x", "javascript:alert(1)", "data:text/html,x", "nope", 5]) {
      expect(isWebUrl(bad)).toBe(false);
      await expect(h.browser_tabs({ op: "open", url: bad })).rejects.toThrow(/http\(s\)/);
    }
    expect(calls).toEqual([]);
  });

  it("requires an integer tabId and rejects unknown ops", async () => {
    await expect(h.browser_tabs({ op: "switch" })).rejects.toThrow(/tabId/);
    await expect(h.browser_tabs({ op: "close", tabId: "1" })).rejects.toThrow(/tabId/);
    await expect(h.browser_tabs({ op: "wipe" })).rejects.toThrow(/Unknown/);
    expect(await h.browser_tabs({ op: "close", tabId: 3 })).toEqual({ closed: 3 });
    expect(await h.browser_tabs({ op: "list" })).toHaveLength(1);
  });

  it("is unavailable without an implementation", async () => {
    const bare = createHandlers({ cdp: { send: async () => ({}) as never, once: async () => ({}), tab: async () => ({ url: "", title: "" }) }, consoleLog: () => [] });
    await expect(bare.browser_tabs({ op: "list" })).rejects.toThrow(/not available/);
  });
});
