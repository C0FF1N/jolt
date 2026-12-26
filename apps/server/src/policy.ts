import { isAbsolute, relative, resolve } from "node:path";

import { env } from "@repo/config/env";

import { BrowserMcpError } from "@/errors";

/**
 * User-chosen limits on what the agent may do, read from the environment of the MCP server:
 *  - JOLT_POLICY=read-only   inspect and scroll only; clicks, typing, key presses, selects and
 *                            navigation are refused.
 *  - JOLT_ALLOWED_HOSTS=a.com,b.org   navigate only to these hosts (and their subdomains).
 *  - JOLT_UPLOAD_DIRS=/path/a,/path/b   upload_file may only send files from these folders.
 * Default is unrestricted ("standard"). Note: host limits apply to navigate actions; a click on a
 * link can still leave the allowed sites, so pair this with read-only for strict sessions.
 */
export type Policy = {
  mode: "standard" | "read-only" | "ask";
  allowedHosts: string[];
  /** JOLT_UPLOAD_DIRS: when set, upload_file only accepts files inside these folders. */
  uploadDirs: string[];
};

export function readPolicy(get: (name: string) => string | undefined = env): Policy {
  const raw = get("POLICY")?.trim().toLowerCase();
  const mode = raw === "read-only" || raw === "ask" ? raw : "standard";
  const allowedHosts = (get("ALLOWED_HOSTS") ?? "")
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
  const uploadDirs = (get("UPLOAD_DIRS") ?? "")
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => resolve(d));
  return { mode, allowedHosts, uploadDirs };
}

/** True when `file` (already absolute) sits inside one of the allowed folders, or none are configured. */
export function uploadPathAllowed(file: string, dirs: string[]): boolean {
  if (dirs.length === 0) return true;
  const target = resolve(file);
  return dirs.some((d) => {
    const rel = relative(d, target);
    return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
  });
}

/** Element names that suggest an irreversible or money/identity action. */
const RISKY_NAME = /\b(submit|pay|buy|purchase|order|checkout|delete|remove|confirm|send|publish|post|transfer|withdraw|subscribe|sign ?out|log ?out|deactivate|unsubscribe)\b/i;

/**
 * JOLT_POLICY=ask: which actions need the user's click first. Uploads always; a click/hover-free
 * judgement on the element's name for clicks, and typing that submits. Typed text is never inspected
 * or shown. Pure so it can be tested.
 */
export function needsApproval(a: { action: string; element?: string; text?: string; submit?: boolean }): boolean {
  if (a.action === "upload_file") return true;
  if (a.action === "click_at") return true; // nothing names the target, so the user decides
  if (a.action === "click") return RISKY_NAME.test(a.element ?? "");
  if (a.action === "click_text") return RISKY_NAME.test(a.text ?? "");
  if (a.action === "type") return a.submit === true && RISKY_NAME.test(a.element ?? "") ;
  return false;
}

/** One line for the approval card; never includes typed text or file contents. */
export function approvalSummary(a: { action: string; element?: string; text?: string; paths?: string[]; submit?: boolean; x?: number; y?: number }): string {
  if (a.action === "click_at") return `Click at (${a.x}, ${a.y}) in the last screenshot`;
  const el = (a.element ?? (a.action === "click_text" ? a.text : undefined) ?? "element").slice(0, 80);
  if (a.action === "upload_file") return `Upload ${a.paths?.length ?? 0} file(s) to "${el}"`;
  if (a.action === "type") return `Type into "${el}" and submit`;
  return `Click "${el}"`;
}

const READ_ONLY_ALLOWED = new Set(["scroll", "wait", "wait_for", "viewport"]);

export function hostAllowed(url: string, allowed: string[]): boolean {
  if (allowed.length === 0 || url === "about:blank") return true;
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return allowed.some((a) => host === a || host.endsWith(`.${a}`));
}

/** Throws BLOCKED-style INVALID_ARGUMENT-free error when the action violates the policy. */
export function enforcePolicy(policy: Policy, action: string, url?: string): void {
  if (policy.mode === "read-only" && !READ_ONLY_ALLOWED.has(action)) {
    throw new BrowserMcpError(
      "BLOCKED",
      `The "${action}" action is blocked: this session is read-only.`,
      action,
      "Ask the user to restart the server without JOLT_POLICY=read-only if this change is intended.",
    );
  }
  if (action === "navigate" && url !== undefined && !hostAllowed(url, policy.allowedHosts)) {
    throw new BrowserMcpError(
      "BLOCKED",
      `Navigation to ${url} is blocked: the host is not in JOLT_ALLOWED_HOSTS.`,
      action,
      `Allowed: ${policy.allowedHosts.join(", ")}.`,
    );
  }
}
