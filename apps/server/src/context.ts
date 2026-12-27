
import { env } from "@repo/config/env";
import { mcpConfig } from "@repo/config/mcp.config";
import type { MessagePayload, MessageType } from "@repo/messaging/types";
import type { SocketMessageMap } from "@repo/types/messages/ws";

import { BrowserMcpError } from "@/errors";
import type { ExtensionLink, ProfileId } from "@/transport/link";
import type { Hub } from "@/hub";

const noConnectionMessage = `No browser tab is connected. Open the Jolt extension on the tab you want to automate and press Connect (it finds this server by itself).`;

/**
 * How long a tool call waits for the extension to (re)connect before failing with NO_CONNECTION.
 * Covers the extension's reconnect after a service-worker restart or a quick server bounce, so the
 * agent never sees a transient drop. Skipped when the user disconnected on purpose.
 */
const CONNECT_GRACE_MS = (() => {
  const v = Number(env("CONNECT_GRACE_MS"));
  return Number.isFinite(v) && v >= 0 ? v : 4000;
})();

const WANT_WINDOW_MS = 120_000;

/** Numeric comparison of dotted versions ("1.10.0" is newer than "1.9.0"). */
export function olderThan(a: string, b: string): boolean {
  return a.localeCompare(b, "en", { numeric: true }) < 0;
}

/** Message types that only read page state and may overlap with each other. */
const READ_ONLY = new Set<string>([
  "getUrl",
  "getTitle",
  "browser_snapshot",
  "browser_snapshot_bundle",
  "browser_screenshot",
  "browser_get_console_logs",
]);

/** One connected browser profile: its link, its own action queue and its own snapshot state. */
export class Context {
  private _link: ExtensionLink | undefined;

  /** Which Chrome profile this context drives; "default" for extensions that do not say. */
  profile: ProfileId = { id: "default", name: "default" };

  /** The hub this context belongs to (lists the other profiles for browser_profiles). */
  hub?: Hub;

  /**
   * `activity`: shared with the other profiles so the popup shows one list.
   * `failure`: set on a stand-in context (several profiles and none chosen, or an unknown one): any
   * use of the browser throws it, but tools that never touch the browser still work.
   */
  constructor(
    readonly activity: string[] = [],
    private readonly failure?: BrowserMcpError,
  ) {}
  private attachWaiters = new Set<() => void>();
  /** Tail of the queue of state-changing operations (one tab => one at a time). */
  private writeTail: Promise<unknown> = Promise.resolve();

  /** @deprecated kept for source compatibility; prefer `link`. */
  get ws(): never {
    throw new Error("Use context.link instead of context.ws");
  }

  /** Epoch ms of the last tool call that found no tab; drives the popup's "wants a tab" highlight. */
  private lastWantedAt = 0;

  /** True when an AI call recently needed a tab and none is linked, so the popup can point at us. */
  get wantsTab(): boolean {
    return !this.hasWs() && Date.now() - this.lastWantedAt < WANT_WINDOW_MS;
  }

  /** Set by the hub: the profile name to prefix activity lines with, or "" when only one is linked. */
  tag: () => string = () => "";

  /** Newest-last one-liners of what the AI just did; shown in the popup. Never contains typed text. */
  record(line: string): void {
    const tag = this.tag();
    this.activity.push(`${new Date().toTimeString().slice(0, 8)} ${tag ? `[${tag}] ` : ""}${line}`.slice(0, 120));
    if (this.activity.length > 8) this.activity.shift();
  }

  /** Site guides already pointed out to this profile (the hint is shown once). */
  readonly hintedGuides = new Set<string>();

  /**
   * Last snapshot the model was shown, per mode, for browser_snapshot {diff:true}. One slot per mode so
   * the interactive snapshots taken after actions and by browser_find do not erase the full one.
   */
  lastSnapshot: Partial<Record<"full" | "interactive", string>> = {};

  /** The tab this context acts in; undefined = the profile's current tab. */
  tab?: number;
  private tabContexts = new Map<number, Context>();

  /**
   * The same profile and link, but acting in one named tab, with its own action queue and snapshot state,
   * so work in different tabs runs at the same time while actions inside one tab stay in order.
   */
  forTab(tab: number): Context {
    let c = this.tabContexts.get(tab);
    if (!c) {
      c = Object.create(this, {
        tab: { value: tab },
        lastSnapshot: { value: {}, writable: true },
        writeTail: { value: Promise.resolve(), writable: true },
      }) as Context;
      this.tabContexts.set(tab, c);
    }
    return c;
  }

  private async sendIn(type: string, payload: unknown, options: { timeoutMs?: number }): Promise<unknown> {
    const link = await this.requireLink();
    if (this.tab !== undefined && !link.has("parallelTabs")) {
      throw new BrowserMcpError("UNSUPPORTED", "The connected extension cannot act in a tab other than the current one.", type, "Update the Jolt extension, or use browser_tabs switch.");
    }
    return link.send(type, payload, { ...options, tab: this.tab });
  }

  /** Set by the server so the error can name this project and port. */
  identity = "";

  get link(): ExtensionLink {
    if (this.failure) throw this.failure;
    if (!this._link || !this._link.isOpen) {
      this.lastWantedAt = Date.now();
      throw new BrowserMcpError(
        "NO_CONNECTION",
        `${noConnectionMessage}${this.identity ? ` In the popup, pick the entry "${this.identity}".` : ""}`,
        undefined,
        "Open the extension popup on the target tab and click Connect.",
      );
    }
    return this._link;
  }

  /** Like `link`, but first gives a dropped extension a moment to reconnect. */
  async requireLink(graceMs: number = CONNECT_GRACE_MS): Promise<ExtensionLink> {
    if (this.failure) throw this.failure;
    if (this._link?.isOpen) return this._link;
    if (graceMs > 0 && !this._link?.saidGoodbye) await this.waitForAttach(graceMs);
    return this.link;
  }

  private waitForAttach(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.attachWaiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.attachWaiters.add(done);
    });
  }

  /** Attach a new extension socket, rejecting anything pending on the old one. */
  attach(link: ExtensionLink): ExtensionLink {
    if (this._link && this._link !== link) {
      this._link.close(
        new BrowserMcpError(
          "REPLACED",
          "Another browser tab connected and replaced this connection.",
          undefined,
          "Retry; the new tab is now the automation target.",
        ),
      );
    }
    this._link = link;
    for (const wake of [...this.attachWaiters]) wake();
    return this._link;
  }

  /** Notices the extension attached to its replies since the last call. */
  takeNotices(): string[] {
    return this._link?.takeNotices() ?? [];
  }

  /** Set when this profile runs an older extension than the server: features then differ per profile. */
  get outdated(): string | undefined {
    if (!this.hasWs() || !this.serverVersion) return undefined;
    const v = this._link?.extensionVersion;
    if (v && !olderThan(v, this.serverVersion)) return undefined;
    return `extension ${v ?? "older than 1.2.0"}, server ${this.serverVersion}: update Jolt in this profile (chrome://extensions > Update, or Reload if unpacked), then press Connect`;
  }

  get extensionVersion(): string | undefined {
    return this._link?.extensionVersion;
  }

  /** Set by the hub; compared with the extension's version. */
  serverVersion = "";

  hasWs(): boolean {
    return !!this._link?.isOpen;
  }

  /** The user disconnected this profile on purpose (not a transient drop it will heal from). */
  get leftOnPurpose(): boolean {
    return !this.hasWs() && !!this._link?.saidGoodbye;
  }

  /** Push an informational frame to the connected extension (no-op when none). */
  notifyExtension(type: string, payload?: unknown): void {
    if (this._link?.isOpen) this._link.notify(type, payload);
  }

  async sendSocketMessage<T extends MessageType<SocketMessageMap>>(
    type: T,
    payload: MessagePayload<SocketMessageMap, T>,
    options: { timeoutMs?: number } = {},
  ): Promise<SocketMessageMap[T]["response"]> {
    // Resolve the link when the call actually runs, not when it is queued: a write that waited its
    // turn across a reconnect must use the new link, not the dead one it saw at enqueue time.
    const run = () => this.sendIn(type, payload, options);
    if (READ_ONLY.has(type)) {
      return (await run()) as SocketMessageMap[T]["response"];
    }
    // Serialize interactions so two actions can never race on the same tab.
    const result = this.writeTail.then(run, run);
    this.writeTail = result.catch(() => undefined);
    return (await result) as SocketMessageMap[T]["response"];
  }

  /** Send a type outside the legacy SocketMessageMap (new capabilities). */
  async sendCustom(
    type: string,
    payload: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<unknown> {
    return this.sendIn(type, payload, options);
  }

  async close() {
    for (const wake of [...this.attachWaiters]) wake();
    this._link?.close(
      new BrowserMcpError("DISCONNECTED", "The MCP server is shutting down."),
    );
    this._link = undefined;
  }
}

export { mcpConfig };
