import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

import { enforcePolicy, hostAllowed, readPolicy, uploadPathAllowed } from "@/policy";

const pol = (o: Record<string, string>) => readPolicy((n) => o[n]);

describe("policy", () => {
  it("defaults to unrestricted", () => {
    expect(() => enforcePolicy(pol({}), "click")).not.toThrow();
    expect(() => enforcePolicy(pol({}), "navigate", "https://anything.test")).not.toThrow();
  });

  it("read-only blocks state changes but allows scroll and waits", () => {
    const p = pol({ POLICY: "read-only" });
    for (const a of ["click", "type", "press_key", "navigate", "select_option", "go_back"]) {
      expect(() => enforcePolicy(p, a)).toThrow(/read-only/);
    }
    for (const a of ["scroll", "wait", "wait_for"]) expect(() => enforcePolicy(p, a)).not.toThrow();
  });

  it("read-only blocks uploads", () => {
    expect(() => enforcePolicy(pol({ POLICY: "read-only" }), "upload_file")).toThrow(/read-only/);
  });

  it("upload dirs: unrestricted by default, otherwise files must sit inside an allowed folder", () => {
    const root = resolve("/jolt-test/uploads");
    expect(uploadPathAllowed(resolve("/anywhere/a.pdf"), [])).toBe(true);
    expect(uploadPathAllowed(join(root, "a.pdf"), [root])).toBe(true);
    expect(uploadPathAllowed(join(root, "sub", "a.pdf"), [root])).toBe(true);
    expect(uploadPathAllowed(join(root, "..", "secret.txt"), [root])).toBe(false);
    expect(uploadPathAllowed(`${root}-evil/a.pdf`, [root])).toBe(false);
    expect(pol({ UPLOAD_DIRS: root }).uploadDirs).toEqual([root]);
  });

  it("allowed hosts match the host and its subdomains only", () => {
    const allowed = ["example.com"];
    expect(hostAllowed("https://example.com/x", allowed)).toBe(true);
    expect(hostAllowed("https://a.example.com", allowed)).toBe(true);
    expect(hostAllowed("https://evilexample.com", allowed)).toBe(false);
    expect(hostAllowed("https://example.com.evil.test", allowed)).toBe(false);
    expect(hostAllowed("not a url", allowed)).toBe(false);
  });
});
