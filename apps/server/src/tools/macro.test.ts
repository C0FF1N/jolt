import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { substitute } from "./find-step";
import { loadMacros, macroVars, validateSteps } from "./macro";

describe("macro helpers", () => {
  it("finds and fills {{vars}} everywhere, verbatim", () => {
    const steps = validateSteps([
      { action: "navigate", url: "https://x.com/{{page}}" },
      { action: "type", find: { role: "textbox", text: "Email" }, text: "{{email}}" },
    ]);
    expect(macroVars(steps).sort()).toEqual(["email", "page"]);
    const filled = substitute(steps, { page: "login", email: "a@b.c {{page}}" });
    expect(filled[0].url).toBe("https://x.com/login");
    expect(filled[1].text).toBe("a@b.c {{page}}"); // an inserted value is never re-expanded
  });

  it("requires find for element actions and bounds the step count", () => {
    expect(() => validateSteps([{ action: "click", ref: "e3" }])).toThrow(/needs find/);
    expect(() => validateSteps([])).toThrow(/1-30/);
    expect(() => validateSteps(Array.from({ length: 31 }, () => ({ action: "wait", time: 1 })))).toThrow(/1-30/);
    expect(validateSteps([{ action: "press_key", key: "Enter" }])).toHaveLength(1);
  });
});

describe("macro file", () => {
  let dir: string | undefined;
  afterEach(async () => dir && (await rm(dir, { recursive: true, force: true })));

  it("treats a missing file as empty and refuses a corrupt one", async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "jolt-macro-"));
    expect(await loadMacros(path.join(dir, "none.json"))).toEqual({});
    const { writeFile } = await import("node:fs/promises");
    await writeFile(path.join(dir, "bad.json"), "{ nope");
    await expect(loadMacros(path.join(dir, "bad.json"))).rejects.toThrow(/Could not read/);
  });
});
