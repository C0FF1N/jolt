import { describe, expect, it } from "vitest";

import type { Cdp } from "./handlers";
import { type RecordedStep, addStep, createHandoff, handoffScript, historySteps } from "./handoff";

describe("handoff", () => {
  it("keeps only the final value typed into a field", () => {
    const steps: RecordedStep[] = [];
    const find = { role: "textbox", text: "Email" };
    addStep(steps, { action: "type", find, text: "a" });
    addStep(steps, { action: "type", find, text: "ab", submit: true });
    addStep(steps, { action: "click", find });
    addStep(steps, { action: "click", find });
    expect(steps.map((s) => s.text ?? s.action)).toEqual(["ab", "click", "click"]);
  });

  it("keeps entries sent one after another from the same field", () => {
    const steps: RecordedStep[] = [];
    const find = { role: "textbox", text: "New item" };
    addStep(steps, { action: "type", find, text: "milk", submit: true });
    addStep(steps, { action: "type", find, text: "bread", submit: true });
    expect(steps.map((s) => s.text)).toEqual(["milk", "bread"]);
  });

  it("tells Back, Forward and a typed address from a followed link", () => {
    const e = (id: number, transitionType = "link") => ({ id, url: `https://a.io/${id}`, transitionType });
    const at = (currentIndex: number, ...entries: ReturnType<typeof e>[]) => ({ currentIndex, entries });
    const three = [e(1), e(2), e(3)];
    expect(historySteps(at(2, ...three), at(0, ...three))).toEqual([{ action: "go_back" }, { action: "go_back" }]);
    expect(historySteps(at(0, ...three), at(1, ...three))).toEqual([{ action: "go_forward" }]);
    expect(historySteps(at(0, e(1)), at(1, e(1), e(2)))).toEqual([]);
    expect(historySteps(at(0, e(1)), at(1, e(1), e(2, "typed")))).toEqual([{ action: "navigate", url: "https://a.io/2" }]);
    expect(historySteps(at(0, e(1)), at(0, e(1)))).toEqual([]);
  });

  it("asks for the history again when Chrome refuses it while pages swap", async () => {
    const entries = [{ id: 1, url: "https://a.io/1" }, { id: 2, url: "https://a.io/2" }];
    let at = 1, refuse = 0;
    const cdp = {
      send: async (m: string) => {
        if (m !== "Page.getNavigationHistory") return { identifier: "1" };
        if (refuse-- > 0) throw { message: "Not attached to an active page" };
        return { currentIndex: at, entries };
      },
      once: async () => undefined, tab: async () => ({ url: "https://a.io/2", title: "" }),
    } as unknown as Cdp;
    const h = createHandoff(cdp, async () => undefined, () => undefined);
    const ask = { message: "go", record: true, waitMs: 20 };
    await h.run(ask);
    at = 0;
    refuse = 3;
    h.onNavigated();
    h.finish(true);
    expect((await h.run({ ...ask, waitMs: 5_000 })).steps).toEqual([{ action: "go_back" }]);
  });

  it("sends a valid script, whatever the message contains", () => {
    const src = handoffScript({ message: '"</script>\u2028`${x}`', record: true, id: "1" });
    expect(() => new Function(src)).not.toThrow();
  });

  it("ignores a stale or malformed report, and hands back steps without a token in the URL", async () => {
    const sent: string[] = [];
    const cdp = { send: async (m: string) => (sent.push(m), { identifier: "1" }), once: async () => undefined, tab: async () => ({ url: "https://a.io/x?token=abc", title: "" }) } as unknown as Cdp;
    const h = createHandoff(cdp, async () => undefined, () => undefined);
    const ask = { message: "go", record: true, waitMs: 20 };
    expect(await h.run(ask)).toEqual({ waiting: true });
    const wait = h.run({ ...ask, waitMs: 5_000 });
    h.onBinding("{");
    h.onBinding(JSON.stringify({ id: "other", done: true }));
    expect(h.message()).toBe("go");
    h.finish(true);
    expect(await wait).toEqual({ done: true, steps: [], skipped: 0, url: "https://a.io/x" });
    expect(sent).toContain("Page.removeScriptToEvaluateOnNewDocument");
  });
});
