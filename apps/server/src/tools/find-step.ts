import { z } from "zod";

import type { Context } from "@/context";
import { BrowserMcpError } from "@/errors";

import { findLines } from "./snapshot";

export const NEEDS_ELEMENT = new Set(["click", "hover", "type", "select_option", "upload_file"]);

export const FindSchema = z.object({
  role: z.string().max(40).optional(),
  text: z.string().max(200).optional(),
  /** Which match, when several have the same role and text (0 = first). */
  nth: z.number().int().min(0).max(200).optional(),
});
export type Find = z.infer<typeof FindSchema>;

/** A step that can name its target with `find` (role and/or text) instead of a ref. */
export type Step = Record<string, unknown> & { action: string; find?: Find };

/** How long a step waits for its element to appear. */
const FIND_WAIT_MS = 5_000;
const FIND_POLL_MS = 200;
const MAX_MATCHES = 300;

const nameOf = (line: string) => line.match(/"((?:[^"\\]|\\.)*)"/)?.[1].replace(/\\(.)/g, "$1");

/** The page's match for `find` right now. Elements whose whole name is the text win over ones that contain it. */
export async function lookUp(context: Context, find: Find, enabledOnly = false): Promise<{ ref: string; name?: string } | undefined> {
  const lines = await findLines(context, find.role, find.text, MAX_MATCHES);
  const want = find.text?.trim().toLowerCase();
  const whole = want ? lines.filter((l) => nameOf(l)?.trim().toLowerCase() === want) : [];
  const line = (whole.length ? whole : lines)[find.nth ?? 0];
  // Judged on the chosen match only: a disabled "Next" must not make "Next steps" the answer.
  if (enabledOnly && line && line.replace(/"(?:[^"\\]|\\.)*"/, "").includes("[disabled]")) return undefined;
  const ref = line?.match(/\[ref=(e\d+)\]/)?.[1];
  return ref ? { ref, name: nameOf(line) } : undefined;
}

const VAR_RE = /\{\{([A-Za-z0-9_]{1,40})\}\}/g;

/** Placeholders used anywhere in a value, e.g. {{email}}. */
export function placeholders(value: unknown): string[] {
  const found = new Set<string>();
  const walk = (v: unknown) => {
    if (typeof v === "string") for (const m of v.matchAll(VAR_RE)) found.add(m[1]);
    else if (v && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(value);
  return [...found];
}

/** Replace {{name}} in every string (values are inserted verbatim, never re-scanned); unknown names stay. */
export function substitute<T>(value: T, vars: Record<string, string>): T {
  if (typeof value === "string") return value.replace(VAR_RE, (all, k: string) => (Object.hasOwn(vars, k) ? vars[k] : all)) as T;
  if (Array.isArray(value)) return value.map((v) => substitute(v, vars)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, substitute(v, vars)])) as T;
  }
  return value;
}

/** Sites switch a field between these while it is used (Wikipedia: searchbox, then combobox), so for typing they are one. */
const FIELD_ROLES = ["textbox", "searchbox", "combobox"];

async function lookUpFor(context: Context, step: Step, find: Find) {
  const hit = await lookUp(context, find);
  if (hit || step.action !== "type" || !find.text || !FIELD_ROLES.includes(find.role ?? "")) return hit;
  for (const role of FIELD_ROLES) {
    const other = role !== find.role && (await lookUp(context, { ...find, role }));
    if (other) return other;
  }
  return undefined;
}

/** Turn `find` into a live ref, waiting for the element to appear like a person would. */
export async function resolveFind(context: Context, step: Step, op: string, deadlineMs = Infinity): Promise<Step> {
  if (!step.find) return step;
  const end = Date.now() + Math.min(FIND_WAIT_MS, deadlineMs);
  let hit = await lookUpFor(context, step, step.find);
  while (!hit && Date.now() < end) {
    await new Promise((r) => setTimeout(r, FIND_POLL_MS));
    hit = await lookUpFor(context, step, step.find);
  }
  if (!hit) {
    throw new BrowserMcpError(
      "INVALID_ARGUMENT",
      `No element found for ${JSON.stringify(step.find)} at step "${step.action}" (waited ${FIND_WAIT_MS / 1000} s).`,
      op,
      op === "browser_macro"
        ? "The page may differ from when the macro was recorded; take a snapshot and re-record it."
        : "Take a snapshot to see what is on the page.",
    );
  }
  const { find, ...rest } = step;
  return { ...rest, ref: hit.ref, element: typeof step.element === "string" ? step.element : (hit.name ?? find.text ?? find.role ?? "element") };
}
