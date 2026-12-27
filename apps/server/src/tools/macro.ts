import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import { env } from "@repo/config/env";

import type { Context } from "@/context";
import { BrowserMcpError } from "@/errors";

import { DEFAULT_WAIT_S, askUser } from "./ask-user";
import { runBatch } from "./batch";
import { FindSchema, NEEDS_ELEMENT, type Step as MacroStep, placeholders, substitute } from "./find-step";
import type { Tool } from "./tool";

const MAX_MACROS = 100;
const MAX_STEPS = 30;
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
const RUN_TIMEOUT_MS = 300_000;

/** Steps name their target with `find` (role and/or text), not a ref. */
export type MacroFile = Record<string, MacroStep[]>;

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
    for (const inner of [step.then, step.else, step.steps]) if (Array.isArray(inner)) validateSteps(inner);
    return step;
  });
}

/** Values a macro needs when it runs, e.g. {{email}}; {{item}} is filled in by its repeat step. */
export const macroVars = (steps: MacroStep[]): string[] => placeholders(steps).filter((v) => v !== "item");

/** One line per recorded step, without what was typed. */
function describeStep(s: MacroStep): string {
  const what = s.find ? `${s.find.role ?? "element"} "${s.find.text ?? ""}"${s.find.nth ? ` (match ${s.find.nth + 1})` : ""}` : String(s.url ?? s.key ?? s.text ?? "");
  const typed = s.action === "type" ? (/^\{\{\w+\}\}$/.test(String(s.text)) ? `, value ${String(s.text)}` : `, ${String(s.text).length} characters`) : "";
  return `${s.action} ${what}${typed}`;
}

const MacroArgs = z.object({
  op: z.enum(["save", "run", "list", "delete", "record"]),
  name: z.string().optional().describe("Macro name: lowercase letters, digits, - and _ (max 40)."),
  steps: z.array(z.unknown()).optional().describe(`save: 1-${MAX_STEPS} actions (same fields as browser_batch). click/hover/type/select_option/upload_file take find:{role?,text?,nth?} instead of ref/element. Use {{var}} in any string for run-time values (e.g. a password) instead of saving them.`),
  waitSeconds: z.number().int().min(1).max(600).optional().describe(`record: how long this call waits for the user (default ${DEFAULT_WAIT_S}).`),
  vars: z.record(z.string()).optional().describe("run: values for the macro's {{var}} placeholders."),
});

export const macro: Tool = {
  schema: {
    name: "browser_macro",
    description:
      "Save a repeatable browser routine under a name and run it later with different values, without re-planning every step. Elements are found by role/text at run time. Ops: save, run, list, delete, and record: the user does the task once in the tab and presses Done, and Jolt saves their clicks and typing as the macro (passwords become {{password}}).",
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
    if ((a.op === "save" || a.op === "record") && !(a.name in all) && Object.keys(all).length >= MAX_MACROS) {
      throw new BrowserMcpError("INVALID_ARGUMENT", `At most ${MAX_MACROS} macros.`, "browser_macro", "Delete one first.");
    }
    if (a.op === "record") {
      const r = await askUser(context, `Do the task once from start to finish, then press Done. It will be saved as "${a.name}".`, a.waitSeconds, true);
      if (r.waiting) return text(`Still recording "${a.name}". Call browser_macro record with the same name again to keep waiting for the user.`);
      if (!r.done) return text("The user cancelled the recording; nothing was saved.", true);
      const recorded = [...(r.url ? [{ action: "navigate", url: r.url }] : []), ...(r.steps ?? [])];
      if (!r.steps?.length) return text("The user pressed Done, but no clicks or typing were recorded; nothing was saved.", true);
      const steps = validateSteps(recorded);
      await saveMacros({ ...(await loadMacros()), [a.name]: steps });
      const vars = macroVars(steps);
      return text(
        `Saved "${a.name}":\n${steps.map((s, i) => `${i + 1}. ${describeStep(s)}`).join("\n")}` +
          (vars.length ? `\nRun it with vars: ${vars.join(", ")}.` : "") +
          (r.skipped ? `\nWARNING: ${r.skipped} action(s) could not be recorded (no name or text, or past the ${MAX_STEPS}-step limit). Check the steps before relying on it.` : ""),
      );
    }
    if (a.op === "save") {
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
    const out = await runBatch(context, substitute(steps, a.vars ?? {}), { onError: "stop", timeoutMs: RUN_TIMEOUT_MS, op: "browser_macro" });
    const lines = out.results
      .filter((r) => r.status !== "skipped")
      .map((r) => `${r.index + 1}. ${r.error ? `FAILED: ${r.error.message}` : r.message}${r.data === undefined ? "" : `\n${JSON.stringify(r.data)}`}`);
    if (!out.ok) return text(`${lines.join("\n")}\nStopped at step ${lines.length} of ${steps.length}.`, true);
    return text(`${lines.join("\n")}\nMacro "${a.name}" finished.`);
  },
};
