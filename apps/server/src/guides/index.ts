import type { Context } from "@/context";

import { GOOGLE_ADS_GUIDE } from "./google-ads";

/** Built-in site playbooks: where things are on a site the agent drives often. */
export const GUIDES: Record<string, { hosts: string[]; text: string }> = {
  "google-ads": { hosts: ["ads.google.com"], text: GOOGLE_ADS_GUIDE },
};

/** The guide for a page URL, if any (exact host or a subdomain of it). */
export function guideFor(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  return Object.keys(GUIDES).find((k) => GUIDES[k].hosts.some((h) => host === h || host.endsWith(`.${h}`)));
}

/** One-time pointer (per profile) added to a snapshot when the page has a guide; "" otherwise. */
export function guideHint(context: Context, url: string): string {
  const site = guideFor(url);
  if (!site || context.hintedGuides.has(site)) return "";
  context.hintedGuides.add(site);
  return `\n- Site guide: call browser_guide {site: "${site}"} once for where things are on this site.`;
}
