import { describe, expect, it } from "vitest";

import type { Context } from "@/context";
import { captureAriaSnapshot, captureSnapshotDiff } from "@/utils/aria-snapshot";

import { findLines } from "./snapshot";

/** A context whose extension answers snapshot bundles from `trees[mode]`. */
function fakeContext(trees: Record<string, string>) {
  const asked: string[] = [];
  const ctx = {
    hintedGuides: new Set<string>(),
    lastSnapshot: {},
    requireLink: async () => new Set(["snapshotBundle", "snapshotMode"]),
    sendCustom: async (_type: string, p: { mode?: string }) => {
      const mode = p.mode ?? "full";
      asked.push(mode);
      return { url: "https://x/", title: "X", snapshot: trees[mode] };
    },
  } as unknown as Context;
  return { ctx, asked };
}

describe("browser_find", () => {
  it("looks in the full tree when the interactive one has no match (grid rows)", async () => {
    const { ctx, asked } = fakeContext({
      interactive: '- document [ref=e1]:\n  - button "Columns" [ref=e2]',
      full: '- document [ref=e1]:\n  - grid "Conversions" [ref=e2]:\n    - row "Lead form Active 12" [ref=e3]',
    });
    expect(await findLines(ctx, "row", undefined, 20)).toEqual(['- row "Lead form Active 12" [ref=e3]']);
    expect(asked).toEqual(["interactive", "full"]);
  });

  it("stays on the cheap interactive tree when it matches", async () => {
    const { ctx, asked } = fakeContext({ interactive: '- button "Columns" [ref=e2]', full: "" });
    expect(await findLines(ctx, "button", "col", 20)).toHaveLength(1);
    expect(asked).toEqual(["interactive"]);
  });
});

describe("browser_snapshot diff", () => {
  it("survives interactive snapshots and finds taken in between", async () => {
    const trees = { full: '- button "A" [ref=e1]', interactive: '- button "A" [ref=e1]' };
    const { ctx } = fakeContext(trees);
    await captureAriaSnapshot(ctx, { mode: "full" });
    await captureAriaSnapshot(ctx, { mode: "interactive" }); // e.g. the snapshot after a click
    await findLines(ctx, "link", undefined, 5); // no match: also reads the full tree
    trees.full = '- button "A" [ref=e1]\n- alert "Saved" [ref=e2]';
    const out = await captureSnapshotDiff(ctx, "full");
    const text = out.content[0].type === "text" ? out.content[0].text : "";
    expect(text).not.toContain("No earlier");
    expect(text).toContain('alert "Saved"');
  });
});
