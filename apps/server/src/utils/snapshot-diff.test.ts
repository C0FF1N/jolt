import { describe, expect, it } from "vitest";

import { diffSnapshots } from "./snapshot-diff";

const page = (extra: string[] = [], firstRef = 1) =>
  [`- button "Save" [ref=e${firstRef}]`, `- link "Home" [ref=e${firstRef + 1}]`, ...extra].join("\n");

describe("diffSnapshots", () => {
  it("ignores ref renumbering and reports additions", () => {
    const d = diffSnapshots(page(), page([`- alert "Saved" [ref=e9]`], 5));
    expect(d).toMatchObject({ added: 1, removed: 0, unchanged: 2 });
    expect(d.text).toContain('- alert "Saved" [ref=e9]');
  });

  it("reports removals and counts duplicates correctly", () => {
    const prev = `- row "a"\n- row "a"\n- row "b"`;
    const d = diffSnapshots(prev, `- row "a"\n- row "c"`);
    expect(d).toMatchObject({ added: 1, removed: 2, unchanged: 1 });
    expect(d.text).toContain('- row "b"');
  });

  it("says nothing changed when identical", () => {
    expect(diffSnapshots(page(), page())).toMatchObject({ added: 0, removed: 0, unchanged: 2 });
  });
});
