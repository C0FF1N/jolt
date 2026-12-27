import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type { Context } from "@/context";
import { BrowserMcpError } from "@/errors";
import { captureAriaSnapshot, capturePageSummary } from "@/utils/aria-snapshot";
import { now } from "@/utils/trace";

import { type Action, ActionSchema, perform } from "./actions";
import { ExtractArgs, readExtract } from "./custom";
import { type Find, FindSchema, NEEDS_ELEMENT, lookUp, resolveFind, substitute } from "./find-step";
import type { Tool, ToolResult } from "./tool";

export const MAX_BATCH_ACTIONS = 20;
const MAX_NESTED_STEPS = 30;
const MAX_ROUNDS = 100;
const MAX_DEPTH = 3;
/** Actions one batch may perform in all, loops included. */
const MAX_RUN_STEPS = 500;
/** How long a `find` step looks again when the page replaced the element it had just found. */
const REPLACED_WAIT_MS = 5_000;
const ELEMENT_GONE = /no longer on the page|is gone and|not visible or has no layout box|the focus is on .* not on the requested field/;
const MAX_DATA_CHARS = 200_000;
/** How long a `text` condition looks for its text before it counts as absent. */
const CONDITION_TEXT_MS = 300;
const DEFAULT_BATCH_TIMEOUT_MS = 60_000;
const MAX_BATCH_TIMEOUT_MS = 300_000;

const BatchArgs = z.object({
  actions: z
    .array(z.unknown())
    .min(1)
    .max(MAX_BATCH_ACTIONS)
    .describe(
      `1-${MAX_BATCH_ACTIONS} actions run strictly in order. Each: {action: navigate|go_back|go_forward|click|hover|type|select_option|upload_file|press_key|click_text|click_at|scroll|wait|wait_for, ...args}. click/hover/type/select_option/upload_file need element+ref from a prior snapshot, or find:{role?,text?,nth?} instead, looked up when the step runs, waiting up to 5 s for it (use it after a navigate in the same batch, when refs are gone). press_key takes an optional repeat (1-100). click_text {text, exact?, nth?} clicks a visible element by its text (no ref; works for custom dropdown options). click_at {x, y, imageWidth?} clicks a point of the last screenshot. wait takes time in seconds, or ms. scroll takes direction (up/down/left/right) and optional pixels, or a ref to scroll into view. extract {kind, selector?} reads data like browser_extract. if {find|text, not?, then:[...], else?:[...]} runs a branch depending on whether an enabled element (find) or text is on the page. repeat {steps:[...], times?, items?:[strings, used as {{item}} in the steps], while?:{find|text, not?}} loops up to ${MAX_ROUNDS} rounds, e.g. extract then click Next while Next exists.`,
    ),
  onError: z
    .enum(["stop", "continue"])
    .optional()
    .describe("stop (default): skip remaining actions after a failure. continue: keep going."),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(MAX_BATCH_TIMEOUT_MS)
    .optional()
    .describe("Total time budget for the whole batch (default 60000)."),
  finalSnapshot: z
    .enum(["none", "summary", "full"])
    .optional()
    .describe("After the batch: none, summary (URL + title, default) or full accessibility snapshot."),
});

type StepResult = {
  index: number;
  action: string;
  status: "ok" | "failed" | "skipped";
  message?: string;
  /** What extract steps read. */
  data?: unknown;
  error?: { code: string; message: string; hint?: string };
  durationMs?: number;
};

export type BatchOutcome = {
  ok: boolean;
  completed: number;
  failed: number;
  skipped: number;
  results: StepResult[];
};

const ConditionShape = {
  find: FindSchema.optional(),
  text: z.string().min(1).max(500).optional(),
  not: z.boolean().optional(),
};
const hasTarget = (c: { find?: Find; text?: string }) => c.text !== undefined || !!c.find?.role || !!c.find?.text;
const NEEDS_TARGET = "needs find:{role?,text?} or text";
const Steps = z.array(z.unknown()).min(1).max(MAX_NESTED_STEPS);
const IfSchema = z.object({ action: z.literal("if"), ...ConditionShape, then: Steps, else: Steps.optional() }).refine(hasTarget, NEEDS_TARGET);
const RepeatSchema = z
  .object({
    action: z.literal("repeat"),
    times: z.number().int().min(1).max(MAX_ROUNDS).optional(),
    items: z.array(z.string().max(2000)).min(1).max(MAX_ROUNDS).optional(),
    while: z.object(ConditionShape).refine(hasTarget, NEEDS_TARGET).optional(),
    steps: Steps,
  })
  .refine((r) => r.times !== undefined || r.items || r.while, "needs times, items or while");
type Condition = { find?: Find; text?: string; not?: boolean };

/** A validated step. Containers hold their steps already validated, so nothing runs unless all of it can. */
type Planned =
  | { kind: "act"; action: Action; find?: Find }
  | { kind: "extract"; args: Record<string, unknown> }
  | { kind: "if"; when: Condition; then: Planned[]; else: Planned[] }
  | { kind: "repeat"; rounds: Planned[][]; while?: Condition };

const nameOf = (p: Planned) => (p.kind === "act" ? p.action.action : p.kind);

/** Fill {{item}} in a repeated step. */
const withItem = (steps: unknown[], item: string) => substitute(steps, { item });

function plan(rawSteps: unknown[], op: string, where = "actions", depth = 0): Planned[] {
  return rawSteps.map((input, i) => {
    const at = `${where}[${i}]`;
    const invalid = (error: z.ZodError) => {
      const issue = error.issues[0];
      return new BrowserMcpError(
        "INVALID_ARGUMENT",
        `${at} is invalid: ${issue.path.join(".") || "action"}: ${issue.message}`,
        op,
        "Fix the action and resend; no actions were executed.",
      );
    };
    let raw = input as Record<string, unknown>;
    if ((raw?.action === "if" || raw?.action === "repeat") && depth >= MAX_DEPTH) {
      throw new BrowserMcpError("INVALID_ARGUMENT", `${at}: if/repeat can be nested ${MAX_DEPTH} deep at most.`, op);
    }
    if (raw?.action === "if") {
      const p = IfSchema.safeParse(raw);
      if (!p.success) throw invalid(p.error);
      const { find, text, not } = p.data;
      return {
        kind: "if",
        when: { find, text, not },
        then: plan(p.data.then, op, `${at}.then`, depth + 1),
        else: plan(p.data.else ?? [], op, `${at}.else`, depth + 1),
      };
    }
    if (raw?.action === "repeat") {
      const p = RepeatSchema.safeParse(raw);
      if (!p.success) throw invalid(p.error);
      const { items, steps, times = MAX_ROUNDS } = p.data;
      const once = items ? [] : plan(steps, op, `${at}.steps`, depth + 1);
      return {
        kind: "repeat",
        while: p.data.while,
        rounds: items
          ? items.slice(0, times).map((item) => plan(withItem(steps, item), op, `${at}.steps`, depth + 1))
          : Array.from({ length: times }, () => once),
      };
    }
    if (raw?.action === "extract") {
      const { action: _a, ...args } = raw;
      const p = ExtractArgs.safeParse(args);
      if (!p.success) throw invalid(p.error);
      return { kind: "extract", args: p.data };
    }
    if (raw?.action === "wait" && typeof raw.ms === "number" && raw.time === undefined) raw = { action: "wait", time: raw.ms / 1000 };
    let find: Find | undefined;
    if (raw?.find !== undefined && raw.ref === undefined && NEEDS_ELEMENT.has(String(raw.action))) {
      const f = FindSchema.safeParse(raw.find);
      if (!f.success) throw invalid(f.error);
      if (f.data.role || f.data.text) {
        find = f.data;
        raw = { element: find.text ?? find.role, ...raw, ref: "e0" }; // the real ref is looked up when the step runs
      }
    }
    const parsed = ActionSchema.safeParse(raw);
    if (!parsed.success) throw invalid(parsed.error);
    return { kind: "act", action: parsed.data, find };
  });
}

async function holds(context: Context, c: Condition): Promise<boolean> {
  let met = true;
  if (c.find?.role || c.find?.text) met = (await lookUp(context, c.find, true)) !== undefined;
  if (met && c.text !== undefined) {
    met = await perform(context, { action: "wait_for", text: c.text, timeoutMs: CONDITION_TEXT_MS }).then(
      () => true,
      (e) => {
        if (e instanceof BrowserMcpError && e.code === "TIMEOUT") return false;
        throw e;
      },
    );
  }
  return met !== (c.not === true);
}

/**
 * Validates everything first (nothing runs if any action is invalid), then runs the steps one after
 * another: later ones depend on earlier ones, so they are never concurrent. Every action goes through the
 * same `perform` primitive as the standalone tools. No per-action snapshots.
 */
export async function runBatch(
  context: Context,
  rawActions: unknown[],
  opts: { onError: "stop" | "continue"; timeoutMs: number; op?: string },
): Promise<BatchOutcome> {
  const op = opts.op ?? "browser_batch";
  const planned = plan(rawActions, op);
  const deadline = now() + opts.timeoutMs;
  let ran = 0;
  let dataChars = 0;

  const outOfTime = () =>
    new BrowserMcpError("TIMEOUT", `Batch time budget of ${opts.timeoutMs}ms was exhausted before this action.`, undefined, "Split the batch or raise timeoutMs.");

  /** One step; containers fold their inner results into one line plus whatever was extracted. */
  async function runOne(p: Planned): Promise<Pick<StepResult, "message" | "data">> {
    const remaining = deadline - now();
    if (remaining <= 0) throw outOfTime();
    if (p.kind === "act") {
      if (++ran > MAX_RUN_STEPS) throw new BrowserMcpError("INVALID_ARGUMENT", `Stopped after ${MAX_RUN_STEPS} actions.`, op, "Continue in another call.");
      const budget = () => Math.max(1, Math.ceil(deadline - now()));
      if (!p.find) return { message: await perform(context, p.action, { deadlineMs: budget() }) };
      const retryUntil = Math.min(deadline, now() + REPLACED_WAIT_MS);
      for (;;) {
        const step = (await resolveFind(context, { ...p.action, find: p.find }, op, budget())) as Action;
        try {
          return { message: await perform(context, step, { deadlineMs: budget() }) };
        } catch (e) {
          // Apps swap an element for a new one as they load. These errors come before any input is sent.
          if (!(e instanceof BrowserMcpError && ELEMENT_GONE.test(e.message)) || now() >= retryUntil) throw e;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    }
    if (p.kind === "extract") {
      const data = await readExtract(context, p.args);
      dataChars += JSON.stringify(data)?.length ?? 0;
      if (dataChars > MAX_DATA_CHARS) throw new BrowserMcpError("INVALID_ARGUMENT", `The batch extracted more than ${MAX_DATA_CHARS} characters.`, "extract", "Narrow it with `selector`, or split the batch.");
      return { message: `Extracted ${String(p.args.kind)}`, data };
    }
    const data: unknown[] = [];
    const collect = (rows: StepResult[], round?: number) => {
      for (const r of rows) if (r.data !== undefined) data.push(r.data);
      const bad = rows.find((r) => r.status === "failed");
      if (bad?.error) failures.push({ ...bad.error, message: `${round === undefined ? "" : `round ${round + 1}, `}step ${bad.index + 1} (${bad.action}): ${bad.error.message}` });
    };
    const failures: NonNullable<StepResult["error"]>[] = [];
    let message: string;
    if (p.kind === "if") {
      const yes = await holds(context, p.when);
      const branch = yes ? p.then : p.else;
      collect(await runAll(branch));
      message = `Condition ${yes ? "met" : "not met"}: ${branch.length ? `ran ${branch.length} step(s)` : "nothing to do"}`;
    } else {
      let round = 0;
      for (; round < p.rounds.length; round++) {
        if (now() >= deadline) {
          failures.push({ code: "TIMEOUT", message: `round ${round + 1}: ${outOfTime().message}`, hint: "Split the batch or raise timeoutMs." });
          break;
        }
        if (p.while && !(await holds(context, p.while))) break;
        collect(await runAll(p.rounds[round]), round);
        if (failures.length && opts.onError === "stop") break;
      }
      message = `Repeated ${Math.min(round, p.rounds.length)} time(s)${p.while && round === p.rounds.length ? "; its condition still holds, so there may be more" : ""}`;
    }
    const got = { message, ...(data.length ? { data } : {}) };
    if (failures.length) throw Object.assign(new BrowserMcpError(failures[0].code as BrowserMcpError["code"], failures[0].message, undefined, failures[0].hint), { partial: got });
    return got;
  }

  async function runAll(steps: Planned[]): Promise<StepResult[]> {
    const results: StepResult[] = [];
    let stopped = false;
    for (const [index, p] of steps.entries()) {
      const action = nameOf(p);
      if (stopped) {
        results.push({ index, action, status: "skipped" });
        continue;
      }
      const startedAt = now();
      const durationMs = () => Math.round(now() - startedAt);
      try {
        results.push({ index, action, status: "ok", ...(await runOne(p)), durationMs: durationMs() });
      } catch (e) {
        const error =
          e instanceof BrowserMcpError ? { code: e.code, message: e.message, hint: e.hint } : { code: "EXTENSION_ERROR", message: String(e) };
        // What a loop read before it failed is still worth having.
        results.push({ index, action, status: "failed", ...(e as { partial?: object }).partial, error, durationMs: durationMs() });
        if (opts.onError === "stop" || now() >= deadline) stopped = true;
      }
    }
    return results;
  }

  const results = await runAll(planned);
  const count = (status: StepResult["status"]) => results.filter((r) => r.status === status).length;
  return { ok: count("failed") === 0, completed: count("ok"), failed: count("failed"), skipped: count("skipped"), results };
}

export const batch: Tool = {
  schema: {
    name: "browser_batch",
    description:
      "Run several browser actions in one call, in order, and return a result per action. Use it for known sequences (fill a form, then submit). Refs must come from a prior snapshot. It can also branch (if) and loop (repeat), e.g. to read every page of a list in one call.",
    inputSchema: zodToJsonSchema(BatchArgs),
  },
  handle: async (context, params): Promise<ToolResult> => {
    const args = BatchArgs.parse(params ?? {});
    const outcome = await runBatch(context, args.actions, {
      onError: args.onError ?? "stop",
      timeoutMs: args.timeoutMs ?? DEFAULT_BATCH_TIMEOUT_MS,
    });
    const content: ToolResult["content"] = [
      { type: "text", text: JSON.stringify(outcome) },
    ];
    const finalMode = args.finalSnapshot ?? "summary";
    try {
      if (finalMode === "full") {
        content.push(...(await captureAriaSnapshot(context)).content);
      } else if (finalMode === "summary") {
        const page = await capturePageSummary(context);
        content.push({ type: "text", text: JSON.stringify({ page }) });
      }
    } catch (e) {
      content.push({
        type: "text",
        text: `Final page state unavailable: ${e instanceof BrowserMcpError ? e.message : String(e)}`,
      });
    }
    return { content, isError: !outcome.ok };
  },
};
