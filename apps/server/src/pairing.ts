import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { env } from "@repo/config/env";

/** HMAC over a direction label and both nonces, so a proof cannot be replayed in the other direction. */
export function pairingMac(secret: string, label: "ext" | "srv", a: string, b: string): string {
  return createHmac("sha256", secret).update(`${label}|${a}|${b}`).digest("hex");
}

export function macEquals(x: string, y: string): boolean {
  const a = Buffer.from(x);
  const b = Buffer.from(y);
  return a.length === b.length && timingSafeEqual(a, b);
}

export const newNonce = (): string => randomBytes(16).toString("hex");

export function pairingFile(): string {
  return join(env("HOME") ?? join(homedir(), ".jolt"), "pairing.json");
}

/** The shared secret, or undefined when pairing is not set up (then the link stays unauthenticated). */
export function loadPairingSecret(file = pairingFile()): string | undefined {
  if (!existsSync(file)) return undefined;
  try {
    const { secret } = JSON.parse(readFileSync(file, "utf8")) as { secret?: unknown };
    return typeof secret === "string" && /^[0-9a-f]{32,}$/.test(secret) ? secret : undefined;
  } catch {
    return undefined;
  }
}

/** Creates the secret if missing (user-only permissions) and returns it. */
export function ensurePairingSecret(file = pairingFile()): string {
  const existing = loadPairingSecret(file);
  if (existing) return existing;
  const secret = randomBytes(16).toString("hex");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ secret }), { mode: 0o600 });
  return secret;
}
