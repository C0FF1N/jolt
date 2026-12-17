import { describe, expect, it } from "vitest";

import type { Context } from "@/context";

import { GUIDES, guideFor, guideHint } from "./index";

describe("site guides", () => {
  it("matches Google Ads by host, including subdomains, and nothing else", () => {
    expect(guideFor("https://ads.google.com/aw/campaigns?ocid=1")).toBe("google-ads");
    expect(guideFor("https://x.ads.google.com/")).toBe("google-ads");
    expect(guideFor("https://notads.google.com/")).toBeUndefined();
    expect(guideFor("https://evil.example/?u=ads.google.com")).toBeUndefined();
    expect(guideFor("not a url")).toBeUndefined();
  });

  it("points to the guide once per profile", () => {
    const ctx = { hintedGuides: new Set<string>() } as unknown as Context;
    expect(guideHint(ctx, "https://ads.google.com/aw/overview")).toContain('browser_guide {site: "google-ads"}');
    expect(guideHint(ctx, "https://ads.google.com/aw/campaigns")).toBe("");
  });

  it("the Google Ads guide covers the main places", () => {
    for (const s of ["Insights and reports", "Report editor", "Search terms", "Accounts > Performance", "G then T", "profile:"]) {
      expect(GUIDES["google-ads"].text).toContain(s);
    }
  });
});
