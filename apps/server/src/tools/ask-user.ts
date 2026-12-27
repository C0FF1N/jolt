import { z } from "zod";
import { zodToJsonSchema } from "zod-to-json-schema";

import type { Context } from "@/context";
import { capturePageSummary } from "@/utils/aria-snapshot";

import { requireCapability } from "./custom";
import type { Step } from "./find-step";
import type { Tool } from "./tool";

/** Under a minute: many MCP clients give up on a call after 60 s. The card stays up between calls. */
export const DEFAULT_WAIT_S = 50;

type Answer = { done?: boolean; waiting?: boolean; steps?: Step[]; skipped?: number; url?: string };

/** Show the user a card in the tab and wait for Done or Cancel. Asking the same again keeps waiting. */
export async function askUser(context: Context, message: string, waitSeconds = DEFAULT_WAIT_S, record = false): Promise<Answer> {
  await requireCapability(context, "askUser", "browser_ask_user", "handing the page to the user");
  context.record?.(record ? "recording your steps" : "waiting for you");
  const waitMs = waitSeconds * 1000;
  return ((await context.sendCustom("browser_ask_user", { message, waitMs, record }, { timeoutMs: waitMs + 15_000 })) ?? {}) as Answer;
}

const AskArgs = z.object({
  message: z.string().min(1).max(500).describe("What the user should do, e.g. \"Sign in and enter the code from your phone\"."),
  waitSeconds: z.number().int().min(1).max(600).optional().describe(`How long this call waits (default ${DEFAULT_WAIT_S}).`),
});

export const askUserTool: Tool = {
  schema: {
    name: "browser_ask_user",
    description:
      "Hand the page to the user for a step only they should do (sign-in, two-factor code, CAPTCHA, a payment): shows a card with your message in the tab and waits until they press Done. Never ask for passwords in chat; use this. If they are not finished in time, call it again with the same message.",
    inputSchema: zodToJsonSchema(AskArgs),
  },
  handle: async (context, params) => {
    const a = AskArgs.parse(params ?? {});
    const text = (t: string, isError = false) => ({ content: [{ type: "text" as const, text: t }], isError });
    const r = await askUser(context, a.message, a.waitSeconds);
    if (r.waiting) return text("The user has not finished yet. Call browser_ask_user again with the same message to keep waiting.");
    if (!r.done) return text("The user pressed Cancel, or the request expired. Ask them in chat how to go on.", true);
    const page = await capturePageSummary(context).catch(() => undefined);
    return text(`The user pressed Done.${page ? ` The tab is now on ${page.url} ("${page.title}").` : ""} Take a new snapshot before going on.`);
  },
};
