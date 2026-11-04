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
  mode: "standard" | "read-only";
  allowedHosts: string[];
  /** JOLT_UPLOAD_DIRS: when set, upload_file only accepts files inside these folders. */
  uploadDirs: string[];
};

export function readPolicy(get: (name: string) => string | undefined = env): Policy {
  const mode = get("POLICY")?.trim().toLowerCase() === "read-only" ? "read-only" : "standard";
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

const READ_ONLY_ALLOWED = new Set(["scroll", "wait", "wait_for"]);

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
