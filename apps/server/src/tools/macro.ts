import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import { env } from "@repo/config/env";

import type { Context } from "@/context";
import { BrowserMcpError } from "@/errors";

import { ActionSchema, perform } from "./actions";
import { findLines } from "./snapshot";
import type { Tool } from "./tool";

const MAX_MACROS = 100;
const MAX_STEPS = 30;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const VAR_RE = /\{\{([A-Za-z0-9_]{1,40})\}\}/g;
export const NEEDS_ELEMENT = new Set(["click", "hover", "type", "select_option", "upload_file"]);

/** A recorded step. click/hover/type/select_option/upload_file name their target with `find` (role and/or text), not a ref. */
export type MacroStep = Record<string, unknown> & { action: string; find?: { role?: string; text?: string } };
export type MacroFile = Record<string, MacroStep[]>;

export const FindSchema = z.object({ role: z.string().max(40).optional(), text: z.string().max(200).optional() });
const StepShape = z.object({ action: z.string(), find: FindSchema.optional() }).passthrough();

export const macroFile = () =>
  path.join(path.resolve(env("MACRO_DIR") || path.join(os.homedir(), ".jolt")), "macros.json");

export async function loadMacros(file = macroFile()): Promise<MacroFile> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as MacroFile) : {};
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new BrowserMcpError("EXTENSION_ERROR", `Could not read the macro file ${file}: ${String(e)}`, "browser_macro", "Fix or delete the file.");
  }
}

async function saveMacros(all: MacroFile, file = macroFile()): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(all, null, 2));
  await rename(tmp, file); // never leave a half-written file behind
}

/** Check a recorded step list (shape only; the real action validation happens when it runs). */
export function validateSteps(steps: unknown[]): MacroStep[] {
  if (steps.length === 0 || steps.length > MAX_STEPS) {
    throw new BrowserMcpError("INVALID_ARGUMENT", `A macro needs 1-${MAX_STEPS} steps.`, "browser_macro");
  }
  return steps.map((raw, i) => {
    const s = StepShape.safeParse(raw);
    if (!s.success) throw new BrowserMcpError("INVALID_ARGUMENT", `steps[${i}] is not a valid step.`, "browser_macro");
    const step = s.data as MacroStep;
    if (NEEDS_ELEMENT.has(step.action) && !step.find?.role && !step.find?.text) {
      throw new BrowserMcpError(
        "INVALID_ARGUMENT",
        `steps[${i}] (${step.action}) needs find: {role?, text?} to locate its element. Refs from a snapshot are not reusable.`,
        "browser_macro",
      );
    }
    return step;
  });
}

/** Placeholders a macro expects, e.g. {{email}}. */
export function macroVars(steps: MacroStep[]): string[] {
  const found = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") for (const m of v.matchAll(VAR_RE)) found.add(m[1]);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(steps);
  return [...found];
}

/** Replace {{name}} in every string (values are inserted verbatim, never re-scanned). */
export function substitute<T>(value: T, vars: Record<string, string>): T {
  if (typeof value === "string") return value.replace(VAR_RE, (_, k: string) => vars[k] ?? "") as T;
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)])) as T;
  }
  return value;
}

/** Turn `find` into a live ref by looking at the page as it is right now. */
export async function resolveFind(context: Context, step: MacroStep, op = "browser_macro"): Promise<MacroStep> {
  if (!step.find) return step;
  const { role, text } = step.find;
  const [line] = await findLines(context, role, text, 1);
  const ref = line?.match(/\[ref=(e\d+)\]/)?.[1];
  if (!ref) {
    throw new BrowserMcpError(
      "INVALID_ARGUMENT",
      `No element found for ${JSON.stringify(step.find)} at step "${step.action}".`,
      op,
      op === "browser_macro"
        ? "The page may differ from when the macro was recorded; take a snapshot and re-record it."
        : "Take a snapshot to see what is on the page.",
    );
  }
  const { find: _find, ...rest } = step;
  const name = line.match(/"([^"]*)"/)?.[1];
  return { ...rest, ref, element: typeof step.element === "string" ? step.element : (name ?? text ?? role ?? "element") };
}

const MacroArgs = z.object({
  op: z.enum(["save", "run", "list", "delete"]),
  name: z.string().optional().describe("Macro name: lowercase letters, digits, - and _ (max 40)."),
  steps: z.array(z.unknown()).optional().describe(`save: 1-${MAX_STEPS} actions (same fields as browser_batch). click/hover/type/select_option/upload_file take find:{role?,text?} instead of ref/element. Use {{var}} in any string for run-time values (e.g. a password) instead of saving them.`),
  vars: z.record(z.string()).optional().describe("run: values for the macro's {{var}} placeholders."),
});

export const macro: Tool = {
  schema: {
    name: "browser_macro",
    description:
      "Save a repeatable browser routine under a name and run it later with different values, without re-planning every step. Elements are found by role/text at run time. Ops: save, run, list, delete.",
    inputSchema: zodToJsonSchema(MacroArgs),
  },
  handle: async (context, params) => {
    const a = MacroArgs.parse(params ?? {});
    const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });
    const all = await loadMacros();
    if (a.op === "list") {
      const rows = Object.entries(all).map(([n, s]) => `${n}: ${s.length} steps${macroVars(s).length ? `, vars: ${macroVars(s).join(", ")}` : ""}`);
      return text(rows.length ? rows.join("\n") : "No saved macros.");
    }
    if (!a.name || !NAME_RE.test(a.name)) {
      throw new BrowserMcpError("INVALID_ARGUMENT", "name must be lowercase letters, digits, - or _ (max 40).", "browser_macro");
    }
    if (a.op === "delete") {
      if (!(a.name in all)) return text(`No macro named "${a.name}".`, true);
      const { [a.name]: _gone, ...rest } = all;
      await saveMacros(rest);
      return text(`Deleted "${a.name}".`);
    }
    if (a.op === "save") {
      if (!(a.name in all) && Object.keys(all).length >= MAX_MACROS) {
        throw new BrowserMcpError("INVALID_ARGUMENT", `At most ${MAX_MACROS} macros.`, "browser_macro", "Delete one first.");
      }
      const steps = validateSteps(a.steps ?? []);
      await saveMacros({ ...all, [a.name]: steps });
      const vars = macroVars(steps);
      return text(`Saved "${a.name}" (${steps.length} steps${vars.length ? `; run with vars: ${vars.join(", ")}` : ""}).`);
    }
    const steps = all[a.name];
    if (!steps) return text(`No macro named "${a.name}".`, true);
    const missing = macroVars(steps).filter((v) => a.vars?.[v] === undefined);
    if (missing.length) {
      throw new BrowserMcpError("INVALID_ARGUMENT", `Missing vars: ${missing.join(", ")}.`, "browser_macro", "Pass them in `vars`.");
    }
    const lines: string[] = [];
    for (const [i, raw] of steps.entries()) {
      try {
        const step = await resolveFind(context, substitute(raw, a.vars ?? {}));
        lines.push(`${i + 1}. ${await perform(context, ActionSchema.parse(step))}`);
      } catch (e) {
        const msg = e instanceof BrowserMcpError ? e.message : String(e);
        lines.push(`${i + 1}. FAILED: ${msg}`);
        return text(`${lines.join("\n")}\nStopped at step ${i + 1} of ${steps.length}.`, true);
      }
    }
    return text(`${lines.join("\n")}\nMacro "${a.name}" finished.`);
  },
};
