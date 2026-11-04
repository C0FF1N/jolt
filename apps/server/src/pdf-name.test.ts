import path from "node:path";
import { describe, expect, it } from "vitest";

import { outputDir, safePdfName } from "@/tools/custom";

describe("safePdfName", () => {
  it("keeps simple names and adds .pdf once", () => {
    expect(safePdfName("report")).toBe("report.pdf");
    expect(safePdfName("report.PDF")).toBe("report.pdf");
  });

  it("cannot escape the output folder", () => {
    for (const evil of ["../../etc/passwd", "..\..\win.ini", "/abs/path", "a/b/c", "...."]) {
      const n = safePdfName(evil);
      expect(n).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]*\.pdf$|^page-\d+\.pdf$/);
      expect(path.dirname(path.join(outputDir(), n))).toBe(outputDir());
    }
  });

  it("falls back to a generated name", () => {
    expect(safePdfName(undefined)).toMatch(/^page-\d+\.pdf$/);
    expect(safePdfName("***")).toMatch(/^-?.*\.pdf$/);
  });
});
