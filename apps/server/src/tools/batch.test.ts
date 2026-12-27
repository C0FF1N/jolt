import { describe, expect, it } from "vitest";

import type { Context } from "@/context";
import { BrowserMcpError } from "@/errors";
import { MAX_BATCH_ACTIONS, batch, runBatch } from "@/tools/batch";

type Call = { type: string; payload: unknown };

/** Minimal Context double: records order, can fail or delay chosen types. */
function fakeContext(opts: {
  failOn?: (c: Call) => Error | undefined;
  delayMs?: number;
} = {}) {
  const calls: Call[] = [];
  const ctx = {
    link: { has: () => true },
    async sendSocketMessage(type: string, payload: unknown) {
      const call = { type, payload };
      calls.push(call);
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      const err = opts.failOn?.(call);
      if (err) throw err;
      if (type === "getUrl") return "http://x/";
      if (type === "getTitle") return "T";
      if (type === "browser_snapshot") return "- document";
      return undefined;
    },
    async sendCustom(type: string, payload: unknown) {
      calls.push({ type, payload });
      return undefined;
    },
  } as unknown as Context;
  return { ctx, calls };
}

const click = (n: string) => ({ action: "click", element: n, ref: "e1" });

describe("runBatch", () => {
  it("runs actions in order and reports each result", async () => {
    const { ctx, calls } = fakeContext();
    const out = await runBatch(ctx, [click("a"), { action: "press_key", key: "Enter" }], {
      onError: "stop",
      timeoutMs: 5000,
    });
    expect(out.ok).toBe(true);
    expect(out.results.map((r) => r.status)).toEqual(["ok", "ok"]);
    expect(calls.map((c) => c.type)).toEqual(["browser_click", "browser_press_key"]);
  });

  it("stops on failure and marks the rest skipped (never silently)", async () => {
    const { ctx, calls } = fakeContext({
      failOn: (c) => (c.type === "browser_click" ? new BrowserMcpError("EXTENSION_ERROR", "Element not found", c.type) : undefined),
    });
    const out = await runBatch(ctx, [click("a"), click("b"), click("c")], { onError: "stop", timeoutMs: 5000 });
    expect(out.results.map((r) => r.status)).toEqual(["failed", "skipped", "skipped"]);
    expect(out.results[0].error?.code).toBe("EXTENSION_ERROR");
    expect(calls).toHaveLength(1);
    expect(out).toMatchObject({ ok: false, failed: 1, skipped: 2, completed: 0 });
  });

  it("continues past a failure when onError=continue", async () => {
    let n = 0;
    const { ctx } = fakeContext({
      failOn: () => (++n === 1 ? new Error("boom") : undefined),
    });
    const out = await runBatch(ctx, [click("a"), click("b")], { onError: "continue", timeoutMs: 5000 });
    expect(out.results.map((r) => r.status)).toEqual(["failed", "ok"]);
  });

  it("rejects an invalid action before executing anything", async () => {
    const { ctx, calls } = fakeContext();
    await expect(
      runBatch(ctx, [click("a"), { action: "evaluate", code: "alert(1)" }], { onError: "stop", timeoutMs: 5000 }),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(calls).toHaveLength(0);
  });

  it("has no arbitrary-JavaScript action", async () => {
    const { ctx } = fakeContext();
    await expect(
      runBatch(ctx, [{ action: "eval", expression: "1" }], { onError: "stop", timeoutMs: 5000 }),
    ).rejects.toBeInstanceOf(BrowserMcpError);
  });

  it("fails the first action past the budget with TIMEOUT and skips the rest", async () => {
    const { ctx } = fakeContext({ delayMs: 60 });
    const out = await runBatch(ctx, [click("a"), click("b"), click("c"), click("d")], {
      onError: "stop",
      timeoutMs: 100,
    });
    const statuses = out.results.map((r) => r.status);
    const firstFailed = statuses.indexOf("failed");
    expect(firstFailed).toBeGreaterThan(0); // something ran before the budget ended
    expect(out.results[firstFailed].error?.code).toBe("TIMEOUT");
    expect(statuses.slice(firstFailed + 1).every((s) => s === "skipped")).toBe(true);
    expect(statuses.slice(0, firstFailed).every((s) => s === "ok")).toBe(true);
  });

  it("executes strictly sequentially (dependent actions never overlap)", async () => {
    let active = 0;
    let maxActive = 0;
    const ctx = {
      link: { has: () => true },
      async sendSocketMessage() {
        active++;
        maxActive = Math.max(maxActive, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      },
    } as unknown as Context;
    await runBatch(ctx, [click("a"), click("b"), click("c")], { onError: "stop", timeoutMs: 5000 });
    expect(maxActive).toBe(1);
  });
});

describe("browser_batch tool", () => {
  it("rejects more than the maximum number of actions", async () => {
    const { ctx } = fakeContext();
    const many = Array.from({ length: MAX_BATCH_ACTIONS + 1 }, () => click("a"));
    await expect(batch.handle(ctx, { actions: many })).rejects.toThrow();
  });

  it("returns structured results plus a page summary, no per-action snapshots", async () => {
    const { ctx, calls } = fakeContext();
    const res = await batch.handle(ctx, { actions: [click("a"), click("b")] });
    expect(res.isError).toBe(false);
    const parsed = JSON.parse((res.content[0] as { text: string }).text);
    expect(parsed.results).toHaveLength(2);
    expect(calls.filter((c) => c.type === "browser_snapshot")).toHaveLength(0);
    expect(calls.map((c) => c.type)).toEqual(["browser_click", "browser_click", "getUrl", "getTitle"]);
  });

  it("flags isError when any action failed", async () => {
    const { ctx } = fakeContext({ failOn: () => new Error("x") });
    const res = await batch.handle(ctx, { actions: [click("a")] });
    expect(res.isError).toBe(true);
  });

  it("typed text is never echoed in the status", async () => {
    const { ctx } = fakeContext();
    const out = await runBatch(ctx, [{ action: "type", element: "pw", ref: "e1", text: "hunter2" }], { onError: "stop", timeoutMs: 5000 });
    expect(JSON.stringify(out)).not.toContain("hunter2");
  });

  it("a timed-out click is reported as an uncertain outcome", async () => {
    const { ctx } = fakeContext({ failOn: () => new BrowserMcpError("TIMEOUT", "timed out", "browser_click") });
    const out = await runBatch(ctx, [click("a")], { onError: "stop", timeoutMs: 5000 });
    expect(out.results[0].error?.message).toMatch(/UNCERTAIN/);
  });
});

describe("batch: find and ms (1.2.0)", () => {
  it("looks `find` up when the step runs, not before the batch", async () => {
    const { ctx, calls } = fakeContext();
    Object.assign(ctx, {
      lastSnapshot: {},
      hintedGuides: new Set(),
      requireLink: async () => ({ has: () => false }),
      sendSocketMessage: async (type: string, payload: unknown) => {
        calls.push({ type, payload });
        return type === "browser_snapshot" ? '- button "Save" [ref=e7]' : "http://x/";
      },
    });
    const out = await runBatch(ctx, [{ action: "navigate", url: "http://x/" }, { action: "click", find: { role: "button", text: "Save" } }], { onError: "stop", timeoutMs: 5000 });
    expect(out.ok).toBe(true);
    expect(calls[0].type).toBe("browser_navigate");
    expect(calls.at(-1)).toMatchObject({ type: "browser_click", payload: { ref: "e7" } });
  });

  it("takes wait in ms, and names the unit when `time` is too big", async () => {
    const { ctx, calls } = fakeContext();
    await runBatch(ctx, [{ action: "wait", ms: 2500 }], { onError: "stop", timeoutMs: 5000 });
    expect(calls[0].payload).toEqual({ time: 2.5 });
    await expect(runBatch(ctx, [{ action: "wait", time: 2500 }], { onError: "stop", timeoutMs: 5000 })).rejects.toThrow(/in seconds/);
  });
});

/** A page with "Next" enabled for the first `pages - 1` reads; interactive snapshots come from sendCustom. */
function pagedContext(pages: number, appearsAfter = 0) {
  let page = 1;
  let looks = 0;
  const typed: string[] = [];
  const ctx = {
    lastSnapshot: {},
    requireLink: async () => ({ has: () => true }),
    async sendSocketMessage(type: string, payload: { text?: string }) {
      if (type === "browser_click") page++;
      if (type === "browser_type") typed.push(payload.text ?? "");
      return undefined;
    },
    async sendCustom(type: string) {
      if (type === "browser_extract") return [`page ${page}`];
      if (type === "browser_wait_for") throw new BrowserMcpError("TIMEOUT", "timed out", type);
      if (++looks <= appearsAfter) return { url: "", title: "", snapshot: "- document" };
      return { url: "", title: "", snapshot: `- button "Next steps" [ref=e1]\n- button "Next" [ref=e2]${page >= pages ? " [disabled]" : ""}\n- textbox "Q" [ref=e3]` };
    },
  } as unknown as Context;
  return { ctx, typed, page: () => page };
}
const run = (ctx: Context, actions: unknown[]) => runBatch(ctx, actions, { onError: "stop", timeoutMs: 10_000 });
const next = { find: { role: "button", text: "next" } };

describe("batch control flow", () => {
  it("repeats while an enabled element is there and returns what it read", async () => {
    const { ctx } = pagedContext(3);
    const out = await run(ctx, [{ action: "repeat", while: next, steps: [{ action: "extract", kind: "text" }, { action: "click", ...next }] }]);
    expect(out.results[0]).toMatchObject({ status: "ok", message: "Repeated 2 time(s)", data: [["page 1"], ["page 2"]] });
  });

  it("fills {{item}}, and takes the else branch when the condition fails", async () => {
    const { ctx, typed } = pagedContext(1);
    const out = await run(ctx, [
      { action: "repeat", items: ["a", "{{item}}"], steps: [{ action: "type", find: { role: "textbox" }, text: "{{item}}!" }] },
      { action: "if", text: "nope", then: [{ action: "press_key", key: "A" }], else: [{ action: "type", find: { role: "textbox" }, text: "else" }] },
    ]);
    expect(out.ok).toBe(true);
    expect(typed).toEqual(["a!", "{{item}}!", "else"]);
  });

  it("waits for an element that is not there yet", async () => {
    const { ctx, page } = pagedContext(2, 3);
    expect((await run(ctx, [{ action: "click", ...next }])).ok).toBe(true);
    expect(page()).toBe(2);
  });

  it("looks again when the page swaps the element it had found, but not after other errors", async () => {
    const { ctx, page } = pagedContext(9);
    const send = ctx.sendSocketMessage.bind(ctx);
    const errors = ['Element ref "e2" is no longer on the page.', "Chrome said no"];
    ctx.sendSocketMessage = (async (type: never, payload: never) => {
      const e = errors.shift();
      if (e) throw new BrowserMcpError("EXTENSION_ERROR", e, type);
      return send(type, payload);
    }) as typeof ctx.sendSocketMessage;
    expect((await run(ctx, [{ action: "click", ...next }])).results[0].error?.message).toBe("Chrome said no");
    expect((await run(ctx, [{ action: "click", ...next }])).ok).toBe(true);
    expect(page()).toBe(2);
  });

  it("checks nested steps, depth and targets before running anything", async () => {
    const { ctx, page } = pagedContext(3);
    const deep = (n: number): unknown => (n ? { action: "repeat", times: 1, steps: [deep(n - 1)] } : { action: "press_key", key: "A" });
    await expect(run(ctx, [{ action: "click", ...next }, { action: "if", ...next, then: [{ action: "bogus" }] }])).rejects.toThrow(/actions\[1\]\.then\[0\]/);
    await expect(run(ctx, [{ action: "repeat", steps: [{ action: "press_key", key: "A" }] }])).rejects.toThrow(/needs times/);
    await expect(run(ctx, [deep(4)])).rejects.toThrow(/nested 3 deep/);
    expect(page()).toBe(1);
  });
});
