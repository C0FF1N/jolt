/** Shapes shared by the service worker and the popup. */

/** What a server announces about itself (probe reply and `welcome` frame). */
export type ServerInfo = {
  name: string;
  version: string;
  protocolVersion: number;
  pid: number;
  port: number;
  startedAt: number;
  /** MCP client that launched this server, e.g. "claude-code"; null until its handshake finishes. */
  client: string | null;
  /** True when some extension already holds this server's single browser link. */
  connected: boolean;
  /** True when the server takes several browser profiles at once, so `connected` does not mean busy. */
  multi?: boolean;
  /** True when the server requires the pairing code before it accepts commands. */
  pairing?: boolean;
  /** Project folder the session runs in, to tell identical clients apart. */
  label?: string;
  /** Short per-session code (e.g. K7QX) that tells sessions apart, even two in the same folder. */
  code?: string;
  /** True when an AI call is waiting for a tab and none is linked. */
  wanting?: boolean;
  /** What the AI did last (newest last), for the popup's activity list. */
  recent?: string[];
};

export type ConnState = "idle" | "connecting" | "connected" | "waiting" | "error";

export type Status = {
  state: ConnState;
  tabId?: number;
  /** Port in use, or the pinned/last port while waiting. */
  port: number;
  /** True when the user fixed a port instead of letting the extension find a server. */
  pinned: boolean;
  error?: string;
  /** Who we are linked to (from the server's welcome frame). */
  server?: ServerInfo;
  /** Last measured round trip to the server, in ms. */
  rttMs?: number;
  /** While waiting: which attempt this is and when the next one fires (epoch ms). */
  attempt?: number;
  nextRetryAt?: number;
  /** An action the AI wants to take that waits for the user (JOLT_POLICY=ask). */
  approval?: { id: string; summary: string };
  /** A step the AI asked the user to do in the page (browser_ask_user). */
  handoff?: string;
};

/** popup -> service worker */
export type Request =
  | { type: "status" }
  | { type: "scan" }
  /** `port` = the user typed a fixed port; `prefer` = which discovered server to try first (not pinned). */
  | { type: "connect"; tabId: number; port?: number; prefer?: number }
  | { type: "disconnect" }
  | { type: "retry" }
  | { type: "approve"; id: string; ok: boolean }
  | { type: "handoff"; done: boolean };

/** service worker -> popup (push) */
export type Push = { type: "status"; status: Status };
